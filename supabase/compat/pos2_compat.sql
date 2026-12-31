-- Upgrades the compact POS schema (products.sell_price, shifts.opened_by,
-- stock_movements.delta_qty, ...) so the app works as it does on the full schema.
--
-- Run this single file in the Supabase SQL Editor. Do not run
-- supabase/migrations/001-021 on this schema. Safe to re-run.
-- Rollback: supabase/compat/pos2_compat_rollback.sql
--
-- What it does:
--   * adds the columns and tables the app reads, keeping existing rows and columns;
--   * issues session tokens from authenticate_pos_user (sent as x-pos-session);
--   * makes every table read-only for clients and routes writes through
--     sync_operation, upsert_shift_sync and create_sale_atomic, which apply
--     each key once inside one transaction;
--   * publishes change signals (table names only) for Realtime.
-- Money and quantities use three decimals, rounded half away from zero per line.

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE SCHEMA IF NOT EXISTS pos_private;
REVOKE ALL ON SCHEMA pos_private FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'products' AND column_name = 'sell_price'
  ) THEN
    RAISE EXCEPTION 'pos2_compat.sql is for the compact schema only (products.sell_price not found)';
  END IF;
END
$$;

-- -----------------------------------------------------------------------------
-- Prepare existing columns
-- -----------------------------------------------------------------------------

ALTER TABLE public.store_settings
  ADD COLUMN IF NOT EXISTS tax_rate numeric(9, 4) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS show_discount_on_invoice boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS show_tax_on_invoice boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS receipt_copies integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS auto_print_receipt boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS invoice_prefix text NOT NULL DEFAULT 'INV-',
  ADD COLUMN IF NOT EXISTS barcode_prefix text NOT NULL DEFAULT '200',
  ADD COLUMN IF NOT EXISTS invoice_footer text,
  ADD COLUMN IF NOT EXISTS low_stock_threshold numeric(16, 3) NOT NULL DEFAULT 5;

DO $$
DECLARE
  r record;
BEGIN
  -- Three decimals for money and quantities.
  FOR r IN
    SELECT c.table_name, c.column_name
    FROM information_schema.columns c
    JOIN (VALUES
      ('products', 'cost_price'), ('products', 'sell_price'), ('products', 'stock_qty'),
      ('customers', 'balance'), ('suppliers', 'balance'),
      ('shifts', 'opening_cash'), ('shifts', 'closing_cash'),
      ('sales', 'subtotal'), ('sales', 'discount'), ('sales', 'tax'), ('sales', 'total'),
      ('sale_items', 'qty'), ('sale_items', 'unit_price'), ('sale_items', 'total'),
      ('purchases', 'total'), ('expenses', 'amount'), ('payments', 'amount'),
      ('stock_movements', 'delta_qty'), ('store_settings', 'low_stock_threshold')
    ) AS t(tbl, col) ON t.tbl = c.table_name AND t.col = c.column_name
    WHERE c.table_schema = 'public' AND c.is_generated = 'NEVER'
      AND (c.data_type <> 'numeric' OR c.numeric_scale < 3)
  LOOP
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN %I TYPE numeric(16, 3) USING %I::numeric', r.table_name, r.column_name, r.column_name);
  END LOOP;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'store_settings' AND column_name = 'tax_rate'
      AND (data_type <> 'numeric' OR numeric_scale < 4)
  ) THEN
    ALTER TABLE public.store_settings ALTER COLUMN tax_rate TYPE numeric(9, 4) USING tax_rate::numeric;
  END IF;

  -- Optional values the app stores as NULL.
  FOR r IN
    SELECT c.table_name, c.column_name
    FROM information_schema.columns c
    JOIN (VALUES
      ('products', 'barcode'), ('products', 'sku'), ('products', 'category_id'),
      ('customers', 'phone'), ('suppliers', 'phone'),
      ('shifts', 'notes'), ('shifts', 'closing_cash'), ('shifts', 'closed_at'),
      ('sales', 'customer_id'), ('purchases', 'supplier_id'), ('expenses', 'notes'),
      ('payments', 'customer_id')
    ) AS t(tbl, col) ON t.tbl = c.table_name AND t.col = c.column_name
    WHERE c.table_schema = 'public' AND c.is_nullable = 'NO'
  LOOP
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN %I DROP NOT NULL', r.table_name, r.column_name);
  END LOOP;

  -- Earlier rules are replaced by the constraints and functions below, which
  -- allow signed stock movements and every payment method the app offers.
  FOR r IN
    SELECT con.conrelid::regclass AS rel, con.conname
    FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    WHERE con.contype = 'c' AND con.conname NOT LIKE 'compat_%' AND c.relnamespace = 'public'::regnamespace
      AND c.relname IN ('store_settings', 'pos_users', 'categories', 'products', 'customers', 'suppliers', 'shifts',
                        'sales', 'sale_items', 'purchases', 'expenses', 'payments', 'stock_movements')
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.rel, r.conname);
  END LOOP;

  FOR r IN
    SELECT c.table_name FROM information_schema.columns c
    WHERE c.table_schema = 'public' AND c.column_name = 'id' AND c.data_type = 'uuid'
      AND c.column_default IS NULL AND c.is_identity = 'NO'
      AND c.table_name IN ('pos_users', 'categories', 'products', 'customers', 'suppliers', 'shifts',
                           'sales', 'sale_items', 'purchases', 'expenses', 'payments', 'stock_movements')
  LOOP
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN id SET DEFAULT gen_random_uuid()', r.table_name);
  END LOOP;
END
$$;

-- -----------------------------------------------------------------------------
-- Columns
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION pos_private.currency_code(p_value text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN upper(btrim(p_value)) ~ '^[A-Z]{3}$' THEN upper(btrim(p_value))
    ELSE COALESCE((jsonb_build_object(
      'د.ل', 'LYD', 'دل', 'LYD', 'دينار ليبي', 'LYD', 'ج.م', 'EGP', 'ر.س', 'SAR', 'د.إ', 'AED',
      'د.ك', 'KWD', 'د.ت', 'TND', 'ر.ق', 'QAR', 'د.ب', 'BHD', 'ر.ع', 'OMR', 'د.أ', 'JOD', 'د.ع', 'IQD',
      'د.ج', 'DZD', 'د.م', 'MAD', '$', 'USD', '€', 'EUR'
    )) ->> replace(btrim(COALESCE(p_value, '')), ' ', ''), 'LYD')
  END;
$$;

ALTER TABLE public.store_settings
  ADD COLUMN IF NOT EXISTS currency_code text,
  ADD COLUMN IF NOT EXISTS locale text NOT NULL DEFAULT 'ar-LY',
  ADD COLUMN IF NOT EXISTS timezone text NOT NULL DEFAULT 'Africa/Tripoli',
  ADD COLUMN IF NOT EXISTS receipt_header text,
  ADD COLUMN IF NOT EXISTS receipt_footer text,
  ADD COLUMN IF NOT EXISTS invoice_header text,
  ADD COLUMN IF NOT EXISTS default_discount_type text,
  ADD COLUMN IF NOT EXISTS session_lock_minutes integer,
  ADD COLUMN IF NOT EXISTS enabled_routes jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS hardware_config jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS theme_palette text NOT NULL DEFAULT 'slate',
  ADD COLUMN IF NOT EXISTS theme_accent text NOT NULL DEFAULT '#334155',
  ADD COLUMN IF NOT EXISTS setup_recreate_admin boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS business_activity text,
  ADD COLUMN IF NOT EXISTS color_mode text NOT NULL DEFAULT 'light',
  ADD COLUMN IF NOT EXISTS tax_enabled boolean,
  ADD COLUMN IF NOT EXISTS rounding_rule text,
  ADD COLUMN IF NOT EXISTS low_stock_alert_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS show_sku_on_receipt boolean;

ALTER TABLE public.store_settings ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

-- Every read and write addresses the row with id 'default'.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.store_settings WHERE id::text = 'default') THEN
    UPDATE public.store_settings SET id = 'default'
    WHERE ctid = (SELECT ctid FROM public.store_settings ORDER BY setup_completed DESC NULLS LAST, updated_at DESC NULLS LAST LIMIT 1);
  END IF;
END
$$;

INSERT INTO public.store_settings (id, store_name, setup_completed)
SELECT 'default', 'متجر المنظومة', false
WHERE NOT EXISTS (SELECT 1 FROM public.store_settings WHERE id::text = 'default');

UPDATE public.store_settings st SET
  currency_code = COALESCE(st.currency_code, pos_private.currency_code(to_jsonb(st) ->> 'currency')),
  default_discount_type = COALESCE(st.default_discount_type,
    CASE WHEN to_jsonb(st) ->> 'default_discount_mode' IN ('percent', 'percentage') THEN 'percent' ELSE 'amount' END),
  session_lock_minutes = COALESCE(st.session_lock_minutes,
    LEAST(240, GREATEST(0, COALESCE((to_jsonb(st) ->> 'auto_lock_minutes')::integer, 0)))),
  business_activity = COALESCE(st.business_activity,
    CASE WHEN to_jsonb(st) ->> 'activity_type' IS DISTINCT FROM 'general'
      THEN left(NULLIF(btrim(to_jsonb(st) ->> 'activity_type'), ''), 60) END),
  tax_rate = CASE WHEN st.tax_rate > 1 THEN st.tax_rate / 100 ELSE COALESCE(st.tax_rate, 0) END,
  tax_enabled = COALESCE(st.tax_enabled, COALESCE(st.tax_rate, 0) > 0 AND COALESCE(st.show_tax_on_invoice, false)),
  rounding_rule = COALESCE(st.rounding_rule, CASE
    WHEN to_jsonb(st) ->> 'rounding_mode' IN ('nearest_0_5', 'nearest_0.5', '0.5', 'half') THEN 'nearest_0_5'
    WHEN to_jsonb(st) ->> 'rounding_mode' IN ('nearest_1', '1', 'nearest', 'whole') THEN 'nearest_1'
    ELSE 'none' END),
  show_sku_on_receipt = COALESCE(st.show_sku_on_receipt, (to_jsonb(st) ->> 'show_barcode_on_receipt')::boolean, false),
  receipt_copies = LEAST(5, GREATEST(1, COALESCE(st.receipt_copies, 1))),
  setup_completed = COALESCE(st.setup_completed, false)
WHERE true;

ALTER TABLE public.store_settings
  ALTER COLUMN currency_code SET DEFAULT 'LYD',
  ALTER COLUMN default_discount_type SET DEFAULT 'amount',
  ALTER COLUMN session_lock_minutes SET DEFAULT 0,
  ALTER COLUMN tax_enabled SET DEFAULT false,
  ALTER COLUMN rounding_rule SET DEFAULT 'none',
  ALTER COLUMN show_sku_on_receipt SET DEFAULT false;

ALTER TABLE public.pos_users ADD COLUMN IF NOT EXISTS last_login_at timestamptz;
UPDATE public.pos_users SET permissions = '{}'::jsonb WHERE permissions IS NULL OR jsonb_typeof(permissions::jsonb) <> 'object';
UPDATE public.pos_users SET is_active = true WHERE is_active IS NULL;

ALTER TABLE public.categories
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS sale_price numeric(16, 3),
  ADD COLUMN IF NOT EXISTS wholesale_price numeric(16, 3) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS min_stock_alert numeric(16, 3) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS allow_backorder boolean NOT NULL DEFAULT false;
UPDATE public.products SET
  sale_price = COALESCE(sale_price, sell_price, 0), sell_price = COALESCE(sale_price, sell_price, 0),
  cost_price = COALESCE(cost_price, 0), stock_qty = COALESCE(stock_qty, 0),
  is_active = COALESCE(is_active, true),
  barcode = NULLIF(btrim(barcode), ''), sku = NULLIF(btrim(sku), '')
WHERE true;
ALTER TABLE public.products
  ALTER COLUMN sale_price SET DEFAULT 0, ALTER COLUMN sale_price SET NOT NULL,
  ALTER COLUMN cost_price SET DEFAULT 0, ALTER COLUMN stock_qty SET DEFAULT 0,
  ALTER COLUMN is_active SET DEFAULT true;

ALTER TABLE public.customers
  ADD COLUMN IF NOT EXISTS address text,
  ADD COLUMN IF NOT EXISTS notes text,
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;
ALTER TABLE public.suppliers
  ADD COLUMN IF NOT EXISTS client_sync_id text,
  ADD COLUMN IF NOT EXISTS address text,
  ADD COLUMN IF NOT EXISTS notes text,
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
UPDATE public.customers SET balance = 0 WHERE balance IS NULL;
UPDATE public.suppliers SET balance = 0 WHERE balance IS NULL;
ALTER TABLE public.customers ALTER COLUMN balance SET DEFAULT 0;
ALTER TABLE public.suppliers ALTER COLUMN balance SET DEFAULT 0;

ALTER TABLE public.shifts
  ADD COLUMN IF NOT EXISTS cashier_id uuid REFERENCES public.pos_users (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS closed_by uuid REFERENCES public.pos_users (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS expected_cash numeric(16, 3),
  ADD COLUMN IF NOT EXISTS difference numeric(16, 3),
  ADD COLUMN IF NOT EXISTS sales_total numeric(16, 3),
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
UPDATE public.shifts SET cashier_id = opened_by WHERE cashier_id IS NULL AND opened_by IS NOT NULL;
-- Shifts opened without an owner belong to nobody and can never be closed from the app.
UPDATE public.shifts SET status = 'closed', closed_at = COALESCE(closed_at, now()),
  closing_cash = COALESCE(closing_cash, opening_cash, 0), expected_cash = COALESCE(opening_cash, 0),
  difference = 0, sales_total = 0, notes = 'أُغلقت تلقائيًا: وردية بلا مستخدم'
WHERE status = 'open' AND cashier_id IS NULL;

ALTER TABLE public.sales
  ADD COLUMN IF NOT EXISTS client_sync_id text,
  ADD COLUMN IF NOT EXISTS invoice_number text,
  ADD COLUMN IF NOT EXISTS cashier_id uuid REFERENCES public.pos_users (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS paid_amount numeric(16, 3),
  ADD COLUMN IF NOT EXISTS remaining_amount numeric(16, 3) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'paid',
  ADD COLUMN IF NOT EXISTS store_snapshot jsonb,
  ADD COLUMN IF NOT EXISTS notes text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
UPDATE public.sales s SET
  invoice_number = COALESCE(s.invoice_number, 'OLD-' || upper(left(s.id::text, 8))),
  paid_amount = COALESCE(s.paid_amount, s.total, 0),
  cashier_id = COALESCE(s.cashier_id, (SELECT sh.cashier_id FROM public.shifts sh WHERE sh.id = s.shift_id))
WHERE s.invoice_number IS NULL OR s.paid_amount IS NULL;

ALTER TABLE public.sale_items
  ADD COLUMN IF NOT EXISTS client_sync_id text,
  ADD COLUMN IF NOT EXISTS unit_cost numeric(16, 3) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS line_total numeric(16, 3),
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
UPDATE public.sale_items SET line_total = COALESCE(total, round(qty * unit_price, 3)) WHERE line_total IS NULL;

ALTER TABLE public.purchases
  ADD COLUMN IF NOT EXISTS client_sync_id text,
  ADD COLUMN IF NOT EXISTS invoice_number text,
  ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES public.pos_users (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS subtotal numeric(16, 3),
  ADD COLUMN IF NOT EXISTS discount numeric(16, 3) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS paid_amount numeric(16, 3),
  ADD COLUMN IF NOT EXISTS remaining_amount numeric(16, 3) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS payment_method text NOT NULL DEFAULT 'cash',
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'paid',
  ADD COLUMN IF NOT EXISTS notes text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
UPDATE public.purchases SET
  invoice_number = COALESCE(invoice_number, 'OLD-' || upper(left(id::text, 8))),
  subtotal = COALESCE(subtotal, total, 0), paid_amount = COALESCE(paid_amount, total, 0)
WHERE invoice_number IS NULL OR paid_amount IS NULL;

ALTER TABLE public.expenses
  ADD COLUMN IF NOT EXISTS category text,
  ADD COLUMN IF NOT EXISTS shift_id uuid REFERENCES public.shifts (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES public.pos_users (id) ON DELETE RESTRICT;
UPDATE public.expenses SET category = COALESCE(NULLIF(btrim(title), ''), 'مصروف') WHERE category IS NULL;

ALTER TABLE public.payments
  ADD COLUMN IF NOT EXISTS client_sync_id text,
  ADD COLUMN IF NOT EXISTS payment_method text,
  ADD COLUMN IF NOT EXISTS sale_id uuid REFERENCES public.sales (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS purchase_id uuid REFERENCES public.purchases (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS supplier_id uuid REFERENCES public.suppliers (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS direction text NOT NULL DEFAULT 'in',
  ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES public.pos_users (id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS notes text;
UPDATE public.payments SET payment_method = COALESCE(method, 'cash') WHERE payment_method IS NULL;

ALTER TABLE public.stock_movements
  ADD COLUMN IF NOT EXISTS client_sync_id text,
  ADD COLUMN IF NOT EXISTS movement_type text,
  ADD COLUMN IF NOT EXISTS qty numeric(16, 3),
  ADD COLUMN IF NOT EXISTS qty_before numeric(16, 3),
  ADD COLUMN IF NOT EXISTS qty_after numeric(16, 3),
  ADD COLUMN IF NOT EXISTS reference_type text,
  ADD COLUMN IF NOT EXISTS reference_id uuid,
  ADD COLUMN IF NOT EXISTS notes text,
  ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES public.pos_users (id) ON DELETE RESTRICT;
UPDATE public.stock_movements SET
  qty = COALESCE(delta_qty, 0),
  movement_type = CASE WHEN reason IN ('sale', 'purchase', 'adjustment', 'sale_return', 'purchase_return') THEN reason ELSE 'adjustment' END,
  notes = COALESCE(notes, reason)
WHERE qty IS NULL;

-- -----------------------------------------------------------------------------
-- New tables
-- -----------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY REFERENCES public.pos_users (id) ON DELETE CASCADE,
  full_name text,
  username text,
  role text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.purchase_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purchase_id uuid NOT NULL REFERENCES public.purchases (id) ON DELETE RESTRICT,
  product_id uuid NOT NULL REFERENCES public.products (id) ON DELETE RESTRICT,
  qty numeric(16, 3) NOT NULL CHECK (qty > 0),
  unit_cost numeric(16, 3) NOT NULL CHECK (unit_cost >= 0),
  line_total numeric(16, 3) NOT NULL CHECK (line_total = round(qty * unit_cost, 3)),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.sale_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_sync_id text UNIQUE,
  sale_id uuid NOT NULL REFERENCES public.sales (id) ON DELETE RESTRICT,
  refund_number text NOT NULL UNIQUE,
  subtotal numeric(16, 3) NOT NULL CHECK (subtotal >= 0),
  discount numeric(16, 3) NOT NULL DEFAULT 0 CHECK (discount >= 0),
  total numeric(16, 3) NOT NULL CHECK (total >= 0),
  cash_refund numeric(16, 3) NOT NULL DEFAULT 0 CHECK (cash_refund >= 0),
  debt_reduction numeric(16, 3) NOT NULL DEFAULT 0 CHECK (debt_reduction >= 0),
  notes text,
  created_by uuid REFERENCES public.pos_users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (total = subtotal - discount),
  CHECK (total = cash_refund + debt_reduction)
);

CREATE TABLE IF NOT EXISTS public.sale_refund_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  refund_id uuid NOT NULL REFERENCES public.sale_refunds (id) ON DELETE RESTRICT,
  sale_item_id uuid NOT NULL REFERENCES public.sale_items (id) ON DELETE RESTRICT,
  product_id uuid NOT NULL REFERENCES public.products (id) ON DELETE RESTRICT,
  qty numeric(16, 3) NOT NULL CHECK (qty > 0),
  unit_price numeric(16, 3) NOT NULL CHECK (unit_price >= 0),
  line_total numeric(16, 3) NOT NULL CHECK (line_total = round(qty * unit_price, 3)),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.document_store_snapshots (
  document_type text NOT NULL CHECK (document_type IN ('sale', 'refund', 'payment', 'statement')),
  document_key text NOT NULL CHECK (char_length(document_key) BETWEEN 1 AND 120),
  store_snapshot jsonb NOT NULL CHECK (jsonb_typeof(store_snapshot) = 'object'),
  created_by uuid REFERENCES public.pos_users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_type, document_key)
);

CREATE TABLE IF NOT EXISTS public.audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid,
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id text NOT NULL,
  old_value jsonb,
  new_value jsonb,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Realtime cannot see the session header, so it only carries which table changed.
CREATE TABLE IF NOT EXISTS public.sync_signals (
  table_name text PRIMARY KEY,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS pos_private.sessions (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES public.pos_users (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '30 days'
);
CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON pos_private.sessions (user_id);

CREATE TABLE IF NOT EXISTS pos_private.login_failures (
  username text PRIMARY KEY,
  failures integer NOT NULL DEFAULT 0,
  window_started_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pos_private.logo_tickets (
  path text PRIMARY KEY,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '5 minutes'
);

CREATE TABLE IF NOT EXISTS pos_private.sync_operations (
  operation_key text PRIMARY KEY CHECK (char_length(operation_key) BETWEEN 8 AND 100),
  kind text NOT NULL,
  actor_id uuid NOT NULL REFERENCES public.pos_users (id) ON DELETE CASCADE,
  result jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sync_operations_actor_idx ON pos_private.sync_operations (actor_id);

CREATE TABLE IF NOT EXISTS pos_private.reset_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL,
  keep_profiles boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE SEQUENCE IF NOT EXISTS pos_private.sale_invoice_seq;
CREATE SEQUENCE IF NOT EXISTS pos_private.sale_refund_seq;
CREATE SEQUENCE IF NOT EXISTS pos_private.purchase_invoice_seq;

-- -----------------------------------------------------------------------------
-- Constraints and indexes
-- -----------------------------------------------------------------------------

DO $$
DECLARE
  v_table text;
  r record;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['products', 'customers', 'suppliers', 'expenses', 'shifts', 'sales',
                                 'sale_items', 'purchases', 'payments', 'stock_movements'] LOOP
    EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS %I ON public.%I (client_sync_id)', 'compat_' || v_table || '_sync_key', v_table);
  END LOOP;

  FOR r IN SELECT * FROM (VALUES
    ('products', 'compat_products_amounts', 'cost_price >= 0 AND sale_price >= 0 AND wholesale_price >= 0 AND stock_qty >= 0 AND min_stock_alert >= 0'),
    ('shifts', 'compat_shifts_status', 'status IN (''open'', ''closed'') AND opening_cash >= 0 AND (closing_cash IS NULL OR closing_cash >= 0)'),
    ('sales', 'compat_sales_status', 'status IN (''draft'', ''issued'', ''paid'', ''partially_paid'', ''void'', ''refunded'', ''partial_refund'')'),
    ('sales', 'compat_sales_amounts', 'discount >= 0 AND total = subtotal - discount AND paid_amount >= 0 AND remaining_amount >= 0'),
    ('sale_items', 'compat_sale_items_amounts', 'qty > 0 AND unit_price >= 0 AND line_total >= 0'),
    ('purchases', 'compat_purchases_amounts', 'total >= 0 AND paid_amount >= 0 AND remaining_amount >= 0'),
    ('expenses', 'compat_expenses_amount', 'amount > 0'),
    ('payments', 'compat_payments_values', 'amount > 0 AND direction IN (''in'', ''out'')'),
    ('stock_movements', 'compat_stock_movements_type', 'movement_type IN (''sale'', ''purchase'', ''adjustment'', ''sale_return'', ''purchase_return'')'),
    ('store_settings', 'compat_settings_values',
      'rounding_rule IN (''none'', ''nearest_0_5'', ''nearest_1'') AND color_mode IN (''light'', ''dark'', ''system'')
       AND default_discount_type IN (''amount'', ''percent'') AND receipt_copies BETWEEN 1 AND 5
       AND session_lock_minutes BETWEEN 0 AND 240 AND tax_rate BETWEEN 0 AND 1 AND low_stock_threshold >= 0')
  ) AS t(tbl, name, rule) LOOP
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT IF EXISTS %I', r.tbl, r.name);
    EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (%s) NOT VALID', r.tbl, r.name, r.rule);
  END LOOP;

  FOR r IN SELECT * FROM (VALUES
    ('products', 'category_id'), ('shifts', 'cashier_id'), ('sales', 'shift_id'), ('sales', 'customer_id'),
    ('sales', 'cashier_id'), ('sales', 'created_at'), ('sale_items', 'sale_id'), ('sale_items', 'product_id'),
    ('purchases', 'supplier_id'), ('purchases', 'created_at'), ('purchase_items', 'purchase_id'),
    ('purchase_items', 'product_id'), ('expenses', 'shift_id'), ('expenses', 'created_at'),
    ('payments', 'sale_id'), ('payments', 'customer_id'), ('payments', 'supplier_id'), ('payments', 'purchase_id'),
    ('stock_movements', 'product_id'), ('stock_movements', 'reference_id'), ('stock_movements', 'created_at'),
    ('sale_refunds', 'sale_id'), ('sale_refund_items', 'refund_id'), ('sale_refund_items', 'sale_item_id'),
    ('audit_log', 'created_at')
  ) AS t(tbl, col) LOOP
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON public.%I (%I)', 'compat_' || r.tbl || '_' || r.col || '_idx', r.tbl, r.col);
  END LOOP;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS compat_sales_idempotency_key ON public.sales (idempotency_key);
CREATE UNIQUE INDEX IF NOT EXISTS compat_sales_invoice_key ON public.sales (invoice_number);
CREATE UNIQUE INDEX IF NOT EXISTS compat_purchases_invoice_key ON public.purchases (invoice_number);
-- Of several open shifts for one user only the newest stays open.
UPDATE public.shifts SET status = 'closed', closed_at = COALESCE(closed_at, now()),
  closing_cash = COALESCE(closing_cash, opening_cash, 0), expected_cash = COALESCE(opening_cash, 0),
  difference = 0, notes = 'أُغلقت تلقائيًا: وردية مكررة'
WHERE id IN (SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY cashier_id ORDER BY opened_at DESC, id) AS n
                             FROM public.shifts WHERE status = 'open') ranked WHERE n > 1);
CREATE UNIQUE INDEX IF NOT EXISTS compat_shifts_one_open ON public.shifts (cashier_id) WHERE status = 'open';

-- -----------------------------------------------------------------------------
-- Session helpers
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION pos_private.token_hash()
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(
    NULLIF(NULLIF(current_setting('request.headers', true), '')::json ->> 'x-pos-session', ''), 'UTF8')), 'hex');
$$;

CREATE OR REPLACE FUNCTION public.pos_actor()
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT s.user_id FROM pos_private.sessions s
  JOIN public.pos_users u ON u.id = s.user_id
  WHERE s.token_hash = pos_private.token_hash() AND s.expires_at > now() AND u.is_active;
$$;

CREATE OR REPLACE FUNCTION public.is_staff()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT public.pos_actor() IS NOT NULL;
$$;

CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.pos_users WHERE id = public.pos_actor() AND role = 'admin');
$$;

CREATE OR REPLACE FUNCTION pos_private.actor(p_admin_only boolean DEFAULT false)
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid := public.pos_actor();
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول لمزامنة البيانات' USING ERRCODE = '28000';
  END IF;
  IF p_admin_only AND NOT public.is_admin() THEN
    RAISE EXCEPTION 'هذه العملية متاحة للمدير فقط' USING ERRCODE = '42501';
  END IF;
  RETURN v_user;
END;
$$;

CREATE OR REPLACE FUNCTION pos_private.has_admin()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.pos_users WHERE role = 'admin' AND is_active);
$$;

CREATE OR REPLACE FUNCTION pos_private.audit(p_action text, p_type text, p_id text, p_old jsonb, p_new jsonb, p_reason text DEFAULT NULL)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  INSERT INTO public.audit_log (actor_id, action, entity_type, entity_id, old_value, new_value, reason)
  VALUES (public.pos_actor(), p_action, p_type, p_id, p_old, p_new, p_reason);
$$;

-- -----------------------------------------------------------------------------
-- Triggers
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION pos_private.touch()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- Keeps the original column names filled alongside the app's names.
CREATE OR REPLACE FUNCTION pos_private.align_columns()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  CASE TG_TABLE_NAME
  WHEN 'products' THEN
    IF TG_OP = 'UPDATE' AND NEW.sell_price IS DISTINCT FROM OLD.sell_price AND NEW.sale_price IS NOT DISTINCT FROM OLD.sale_price THEN
      NEW.sale_price := NEW.sell_price;
    ELSIF TG_OP = 'INSERT' AND COALESCE(NEW.sale_price, 0) = 0 THEN
      NEW.sale_price := COALESCE(NEW.sell_price, 0);
    END IF;
    NEW.sell_price := NEW.sale_price;
  WHEN 'shifts' THEN
    NEW.cashier_id := COALESCE(NEW.cashier_id, NEW.opened_by);
    NEW.opened_by := NEW.cashier_id;
  WHEN 'sale_items' THEN
    NEW.line_total := COALESCE(NEW.line_total, NEW.total);
    NEW.total := NEW.line_total;
  WHEN 'expenses' THEN
    NEW.category := COALESCE(NEW.category, NEW.title);
    NEW.title := NEW.category;
  WHEN 'payments' THEN
    NEW.payment_method := COALESCE(NEW.payment_method, NEW.method);
    NEW.method := NEW.payment_method;
  WHEN 'stock_movements' THEN
    NEW.qty := COALESCE(NEW.qty, NEW.delta_qty);
    NEW.delta_qty := NEW.qty;
    NEW.movement_type := COALESCE(NEW.movement_type, 'adjustment');
    NEW.reason := COALESCE(NEW.reason, NEW.movement_type);
  END CASE;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION pos_private.signal_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.sync_signals AS s (table_name, changed_at) VALUES (TG_TABLE_NAME, clock_timestamp())
  ON CONFLICT (table_name) DO UPDATE SET changed_at = EXCLUDED.changed_at
  WHERE s.changed_at < transaction_timestamp();
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION pos_private.mirror_profile()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.profiles (id, full_name, username, role, is_active)
  VALUES (NEW.id, COALESCE(NULLIF(btrim(NEW.full_name), ''), NEW.username), NEW.username,
          CASE WHEN NEW.role = 'admin' THEN 'admin' ELSE 'cashier' END, COALESCE(NEW.is_active, true))
  ON CONFLICT (id) DO UPDATE SET full_name = EXCLUDED.full_name, username = EXCLUDED.username,
    role = EXCLUDED.role, is_active = EXCLUDED.is_active, updated_at = now();
  IF TG_OP = 'UPDATE' AND (NOT NEW.is_active OR NEW.password_hash IS DISTINCT FROM OLD.password_hash OR NEW.role IS DISTINCT FROM OLD.role) THEN
    DELETE FROM pos_private.sessions
    WHERE user_id = NEW.id AND (NOT NEW.is_active OR token_hash IS DISTINCT FROM pos_private.token_hash());
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS compat_mirror_profile ON public.pos_users;
CREATE TRIGGER compat_mirror_profile AFTER INSERT OR UPDATE OF full_name, role, is_active, password_hash ON public.pos_users
  FOR EACH ROW EXECUTE FUNCTION pos_private.mirror_profile();
INSERT INTO public.profiles (id, full_name, username, role, is_active)
SELECT id, COALESCE(NULLIF(btrim(full_name), ''), username), username,
       CASE WHEN role = 'admin' THEN 'admin' ELSE 'cashier' END, COALESCE(is_active, true)
FROM public.pos_users ON CONFLICT (id) DO NOTHING;

DO $$
DECLARE
  v_table text;
BEGIN
  FOREACH v_table IN ARRAY ARRAY['products', 'shifts', 'sale_items', 'expenses', 'payments', 'stock_movements'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS compat_align ON public.%I', v_table);
    EXECUTE format('CREATE TRIGGER compat_align BEFORE INSERT OR UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION pos_private.align_columns()', v_table);
  END LOOP;
  FOREACH v_table IN ARRAY ARRAY['store_settings', 'categories', 'products', 'customers', 'suppliers', 'shifts', 'sales', 'purchases', 'pos_users'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS compat_touch ON public.%I', v_table);
    EXECUTE format('CREATE TRIGGER compat_touch BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION pos_private.touch()', v_table);
  END LOOP;
  FOREACH v_table IN ARRAY ARRAY['store_settings', 'categories', 'products', 'customers', 'suppliers', 'shifts',
                                 'sales', 'sale_refunds', 'purchases', 'expenses', 'payments', 'profiles'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS compat_signal ON public.%I', v_table);
    EXECUTE format('CREATE TRIGGER compat_signal AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION pos_private.signal_change()', v_table);
  END LOOP;
END
$$;

-- -----------------------------------------------------------------------------
-- Users
-- -----------------------------------------------------------------------------

-- The original functions are kept aside for rollback.
DO $$
DECLARE
  v_fn record;
BEGIN
  FOR v_fn IN
    SELECT p.oid::regprocedure AS signature, p.proname, p.proargnames AS args FROM pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname IN ('authenticate_pos_user', 'create_pos_user', 'list_pos_users', 'update_pos_user', 'has_pos_users',
                        'upsert_store_settings_sync', 'upsert_shift_sync', 'create_sale_atomic')
  LOOP
    IF obj_description(v_fn.signature::oid, 'pg_proc') = 'pos2_compat'
       -- Installed by an earlier run of this file, before it was marked.
       OR (v_fn.proname = 'upsert_shift_sync' AND 'p_occurred_at' = ANY (COALESCE(v_fn.args, '{}')))
       OR (v_fn.proname = 'upsert_store_settings_sync' AND to_regprocedure('pos_private.patch_settings(jsonb)') IS NOT NULL)
       OR EXISTS (SELECT 1 FROM pg_proc q WHERE q.pronamespace = 'pos_private'::regnamespace AND q.proname = v_fn.proname) THEN
      EXECUTE format('DROP FUNCTION %s', v_fn.signature);
    ELSE
      EXECUTE format('ALTER FUNCTION %s SET SCHEMA pos_private', v_fn.signature);
    END IF;
  END LOOP;
END
$$;

CREATE OR REPLACE FUNCTION pos_private.fail(p_error text)
RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$ SELECT jsonb_build_object('ok', false, 'error', p_error); $$;

CREATE OR REPLACE FUNCTION pos_private.permissions(p_value jsonb, p_role text)
RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_object_agg(k, CASE
    WHEN p_role = 'admin' THEN true
    WHEN jsonb_typeof(p_value -> k) = 'boolean' THEN (p_value ->> k)::boolean
    WHEN jsonb_typeof(p_value) = 'array' AND p_value <> '[]'::jsonb THEN p_value ? k
    ELSE k <> 'settings' END)
  FROM unnest(ARRAY['pos', 'products', 'sales', 'customers', 'expenses', 'settings']) k;
$$;

CREATE OR REPLACE FUNCTION pos_private.user_json(u public.pos_users)
RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('id', u.id, 'username', u.username, 'full_name', u.full_name, 'role', u.role,
    'permissions', pos_private.permissions(u.permissions::jsonb, u.role), 'is_active', u.is_active,
    'last_login_at', u.last_login_at, 'created_at', u.created_at);
$$;

CREATE FUNCTION public.has_pos_users()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.pos_users);
$$;

CREATE FUNCTION public.authenticate_pos_user(p_username text, p_password text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_key text := left(lower(btrim(COALESCE(p_username, ''))), 64);
  v_user public.pos_users;
  v_token text;
BEGIN
  IF EXISTS (SELECT 1 FROM pos_private.login_failures
             WHERE username = v_key AND failures >= 10 AND window_started_at > now() - interval '5 minutes') THEN
    RETURN pos_private.fail('محاولات كثيرة. انتظر 5 دقائق ثم أعد المحاولة.');
  END IF;

  SELECT * INTO v_user FROM public.pos_users WHERE lower(username) = v_key LIMIT 1;
  IF v_user.id IS NULL OR COALESCE(v_user.password_hash, '') !~ '^\$2[aby]\$'
     OR v_user.password_hash <> crypt(COALESCE(p_password, ''), v_user.password_hash) THEN
    DELETE FROM pos_private.login_failures WHERE window_started_at < now() - interval '5 minutes';
    INSERT INTO pos_private.login_failures (username, failures) VALUES (v_key, 1)
    ON CONFLICT (username) DO UPDATE SET failures = pos_private.login_failures.failures + 1;
    RETURN pos_private.fail('اسم المستخدم أو كلمة المرور غير صحيحة.');
  END IF;
  IF NOT v_user.is_active THEN
    RETURN pos_private.fail('هذا الحساب غير نشط. تواصل مع المدير.');
  END IF;

  DELETE FROM pos_private.login_failures WHERE username = v_key;
  DELETE FROM pos_private.sessions WHERE expires_at < now();
  v_token := encode(gen_random_bytes(32), 'hex');
  INSERT INTO pos_private.sessions (token_hash, user_id)
  VALUES (encode(sha256(convert_to(v_token, 'UTF8')), 'hex'), v_user.id);
  UPDATE public.pos_users SET last_login_at = now() WHERE id = v_user.id;
  RETURN jsonb_build_object('ok', true, 'user', pos_private.user_json(v_user), 'session_token', v_token);
END;
$$;

CREATE FUNCTION public.list_pos_users()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid := public.pos_actor();
  v_admin boolean := public.is_admin();
BEGIN
  IF v_user IS NULL THEN
    RETURN CASE WHEN pos_private.has_admin()
      THEN '[{"id":"admin","username":"","role":"admin","is_active":true}]'::jsonb ELSE '[]'::jsonb END;
  END IF;
  RETURN COALESCE((SELECT jsonb_agg(pos_private.user_json(u) ORDER BY u.created_at)
                   FROM public.pos_users u WHERE v_admin OR u.id = v_user), '[]'::jsonb);
END;
$$;

CREATE FUNCTION public.create_pos_user(
  p_username text, p_password text, p_full_name text,
  p_role text DEFAULT 'cashier', p_permissions jsonb DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_username text := lower(btrim(COALESCE(p_username, '')));
  v_name text := btrim(COALESCE(p_full_name, ''));
  v_user public.pos_users;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('manzuma.setup'));
  IF pos_private.has_admin() THEN
    IF NOT public.is_admin() THEN
      RETURN pos_private.fail('هذه العملية متاحة للمدير فقط.');
    END IF;
  ELSIF p_role IS DISTINCT FROM 'admin' THEN
    RETURN pos_private.fail('أنشئ حساب المدير أولًا.');
  END IF;
  IF COALESCE(p_role, '') NOT IN ('admin', 'cashier') THEN
    RETURN pos_private.fail('دور المستخدم غير صالح.');
  END IF;
  IF char_length(v_username) NOT BETWEEN 2 AND 32 OR v_username ~ '[[:space:]@]' THEN
    RETURN pos_private.fail('اسم المستخدم غير صالح.');
  END IF;
  IF char_length(COALESCE(p_password, '')) NOT BETWEEN 4 AND 72 THEN
    RETURN pos_private.fail('كلمة المرور يجب أن تكون بين 4 و72 خانة.');
  END IF;
  IF char_length(v_name) NOT BETWEEN 2 AND 80 THEN
    RETURN pos_private.fail('أدخل الاسم الكامل (حرفان على الأقل).');
  END IF;
  IF EXISTS (SELECT 1 FROM public.pos_users WHERE lower(username) = v_username) THEN
    RETURN pos_private.fail('اسم المستخدم مستخدم بالفعل.');
  END IF;

  INSERT INTO public.pos_users (id, username, password_hash, full_name, role, permissions, is_active, created_at, updated_at)
  VALUES (gen_random_uuid(), v_username, crypt(p_password, gen_salt('bf')), v_name, p_role,
          pos_private.permissions(p_permissions, p_role), true, now(), now())
  RETURNING * INTO v_user;
  PERFORM pos_private.audit('user_create', 'pos_user', v_user.id::text, NULL, pos_private.user_json(v_user));
  RETURN jsonb_build_object('ok', true, 'id', v_user.id, 'role', v_user.role, 'username', v_user.username,
                            'user', pos_private.user_json(v_user));
END;
$$;

CREATE FUNCTION public.update_pos_user(
  p_target_id uuid, p_full_name text DEFAULT NULL, p_permissions jsonb DEFAULT NULL,
  p_new_password text DEFAULT NULL, p_is_active boolean DEFAULT NULL,
  p_role text DEFAULT NULL, p_actor_id uuid DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  v_actor uuid := public.pos_actor();
  v_old public.pos_users;
  v_new public.pos_users;
  v_role text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('manzuma.setup'));
  IF NOT public.is_admin() THEN
    RETURN pos_private.fail('هذه العملية متاحة للمدير فقط.');
  END IF;
  SELECT * INTO v_old FROM public.pos_users WHERE id = p_target_id FOR UPDATE;
  IF v_old.id IS NULL THEN
    RETURN pos_private.fail('المستخدم غير موجود.');
  END IF;
  IF p_role IS NOT NULL AND p_role NOT IN ('admin', 'cashier') THEN
    RETURN pos_private.fail('دور المستخدم غير صالح.');
  END IF;
  IF p_target_id = v_actor AND p_is_active IS FALSE THEN
    RETURN pos_private.fail('لا يمكن تعطيل حسابك الحالي.');
  END IF;
  IF p_target_id = v_actor AND p_role IS NOT NULL AND p_role <> 'admin' THEN
    RETURN pos_private.fail('لا يمكن تغيير دور حسابك الحالي.');
  END IF;
  IF p_new_password IS NOT NULL AND char_length(p_new_password) NOT BETWEEN 4 AND 72 THEN
    RETURN pos_private.fail('كلمة المرور يجب أن تكون بين 4 و72 خانة.');
  END IF;
  IF p_full_name IS NOT NULL AND char_length(btrim(p_full_name)) NOT BETWEEN 2 AND 80 THEN
    RETURN pos_private.fail('أدخل الاسم الكامل (حرفان على الأقل).');
  END IF;
  v_role := COALESCE(p_role, v_old.role);
  UPDATE public.pos_users SET
    full_name = COALESCE(btrim(p_full_name), full_name),
    role = v_role,
    permissions = pos_private.permissions(COALESCE(p_permissions, permissions::jsonb), v_role),
    is_active = COALESCE(p_is_active, is_active),
    password_hash = CASE WHEN p_new_password IS NULL THEN password_hash ELSE crypt(p_new_password, gen_salt('bf')) END
  WHERE id = p_target_id RETURNING * INTO v_new;
  PERFORM pos_private.audit('user_update', 'pos_user', p_target_id::text, pos_private.user_json(v_old), pos_private.user_json(v_new),
                            CASE WHEN p_new_password IS NOT NULL THEN 'password changed' END);
  RETURN jsonb_build_object('ok', true);
END;
$$;

COMMENT ON FUNCTION public.has_pos_users() IS 'pos2_compat';
COMMENT ON FUNCTION public.authenticate_pos_user(text, text) IS 'pos2_compat';
COMMENT ON FUNCTION public.list_pos_users() IS 'pos2_compat';
COMMENT ON FUNCTION public.create_pos_user(text, text, text, text, jsonb) IS 'pos2_compat';
COMMENT ON FUNCTION public.update_pos_user(uuid, text, jsonb, text, boolean, text, uuid) IS 'pos2_compat';

CREATE OR REPLACE FUNCTION public.end_pos_session()
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  DELETE FROM pos_private.sessions WHERE token_hash = pos_private.token_hash();
$$;

-- -----------------------------------------------------------------------------
-- Settings, setup and snapshots
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.get_setup_status()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object(
    'setup_completed', COALESCE((SELECT setup_completed FROM public.store_settings WHERE id::text = 'default'), false),
    'recreate_admin', false, 'has_admin', pos_private.has_admin());
$$;

CREATE OR REPLACE FUNCTION public.get_public_store_branding()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object('name', store_name, 'logo_url', NULLIF(btrim(logo_url), '')) FROM public.store_settings WHERE id::text = 'default';
$$;

-- Empty values and the placeholders a new database starts with.
CREATE OR REPLACE FUNCTION pos_private.is_blank_setting(p_key text, p_value text)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN COALESCE(btrim(p_value), '') = '' THEN true
    WHEN p_key = 'store_name' THEN lower(btrim(p_value)) IN ('متجري', 'متجر', 'متجر المنظومة', 'my store', 'store', 'default')
    WHEN p_key = 'business_activity' THEN lower(btrim(p_value)) = 'general'
    ELSE false
  END;
$$;

CREATE OR REPLACE FUNCTION pos_private.patch_settings(p_values jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_columns text;
  v_values jsonb;
  v_all jsonb := p_values;
BEGIN
  -- The original columns stay in step with the app's columns.
  IF p_values ? 'business_activity' THEN
    v_all := v_all || jsonb_build_object('activity_type', COALESCE(NULLIF(btrim(p_values ->> 'business_activity'), ''), 'general'));
  END IF;
  IF p_values ->> 'currency_code' IS NOT NULL THEN
    v_all := v_all || jsonb_build_object('currency', p_values ->> 'currency_code');
  END IF;
  -- Text columns that cannot hold NULL keep an empty string.
  SELECT string_agg(format('%I', attname), ', '),
         v_all || COALESCE(jsonb_object_agg(attname, '') FILTER (WHERE attnotnull AND atttypid = 'text'::regtype
                                                               AND v_all -> attname::text = 'null'::jsonb), '{}'::jsonb)
  INTO v_columns, v_values FROM pg_attribute
  WHERE attrelid = 'public.store_settings'::regclass AND attnum > 0 AND NOT attisdropped AND attname <> 'id'
    AND v_all ? attname::text;
  IF v_columns IS NOT NULL THEN
    EXECUTE format('UPDATE public.store_settings SET (%s) = (SELECT %s FROM jsonb_populate_record(NULL::public.store_settings, $1)) WHERE id::text = ''default''',
                   v_columns, v_columns) USING v_values;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.upsert_store_settings_sync(p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_input jsonb := p_payload;
  v_values jsonb;
  v_old jsonb;
  v_key text;
  v_alias text;
  v_updated timestamptz;
BEGIN
  PERFORM pos_private.actor(true);
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' OR octet_length(p_payload::text) > 50000 THEN
    RAISE EXCEPTION 'بيانات الإعدادات غير صالحة';
  END IF;

  INSERT INTO public.store_settings (id, store_name, setup_completed)
  SELECT 'default', 'متجر المنظومة', false
  WHERE NOT EXISTS (SELECT 1 FROM public.store_settings WHERE id::text = 'default')
  ON CONFLICT DO NOTHING;
  SELECT to_jsonb(st) INTO v_old FROM public.store_settings st WHERE st.id::text = 'default' FOR UPDATE;

  FOR v_key, v_alias IN SELECT * FROM (VALUES
    ('store_name', 'name'), ('business_activity', 'activity_type'), ('business_activity', 'business_category'),
    ('currency_code', 'currency'), ('default_discount_type', 'default_discount_mode'),
    ('session_lock_minutes', 'auto_lock_minutes'), ('show_sku_on_receipt', 'show_barcode_on_receipt'),
    ('theme_palette', 'theme_key'), ('theme_accent', 'accent_hex')
  ) AS t(k, a) LOOP
    IF p_payload ? v_alias AND (NOT v_input ? v_key
       OR (v_key IN ('store_name', 'business_activity', 'currency_code')
           AND pos_private.is_blank_setting(v_key, v_input ->> v_key)
           AND NOT pos_private.is_blank_setting(v_key, p_payload ->> v_alias))) THEN
      v_input := v_input || jsonb_build_object(v_key, CASE
        WHEN v_key = 'currency_code' AND NOT pos_private.is_blank_setting(v_key, p_payload ->> v_alias)
          THEN to_jsonb(pos_private.currency_code(p_payload ->> v_alias))
        WHEN v_key = 'default_discount_type'
          THEN to_jsonb(CASE WHEN p_payload ->> v_alias IN ('percent', 'percentage') THEN 'percent' ELSE 'amount' END)
        ELSE p_payload -> v_alias END);
    END IF;
  END LOOP;

  IF p_payload ? 'rounding_mode' AND NOT v_input ? 'rounding_rule' THEN
    v_input := v_input || jsonb_build_object('rounding_rule', CASE
      WHEN p_payload ->> 'rounding_mode' IN ('nearest_0_5', 'nearest_0.5', '0.5', 'half') THEN 'nearest_0_5'
      WHEN p_payload ->> 'rounding_mode' IN ('nearest_1', '1', 'nearest', 'whole') THEN 'nearest_1'
      WHEN p_payload ->> 'rounding_mode' IN ('none', 'off') THEN 'none' END);
  END IF;

  SELECT COALESCE(jsonb_object_agg(key, CASE WHEN jsonb_typeof(value) = 'string' AND btrim(value #>> '{}') = ''
                                             THEN 'null'::jsonb ELSE value END), '{}'::jsonb)
  INTO v_values FROM jsonb_each(v_input)
  WHERE key = ANY (ARRAY['store_name', 'currency_code', 'locale', 'timezone', 'logo_url', 'phone', 'address',
    'tax_rate', 'tax_enabled', 'receipt_header', 'receipt_footer', 'invoice_prefix', 'invoice_header', 'invoice_footer',
    'show_discount_on_invoice', 'show_tax_on_invoice', 'auto_print_receipt', 'default_discount_type',
    'low_stock_threshold', 'low_stock_alert_enabled', 'barcode_prefix', 'session_lock_minutes', 'enabled_routes',
    'hardware_config', 'theme_palette', 'theme_accent', 'color_mode', 'business_activity', 'rounding_rule',
    'receipt_copies', 'show_sku_on_receipt']);

  -- Settings that always hold a value keep it when the payload leaves them empty.
  SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb) INTO v_values FROM jsonb_each(v_values)
  WHERE value <> 'null'::jsonb
     OR key IN ('store_name', 'business_activity', 'phone', 'address', 'currency_code', 'logo_url',
                'receipt_header', 'receipt_footer', 'invoice_header', 'invoice_footer');

  -- Saved identity values are never replaced by empty or placeholder ones.
  FOREACH v_key IN ARRAY ARRAY['store_name', 'business_activity', 'phone', 'address', 'currency_code'] LOOP
    IF v_values ? v_key AND pos_private.is_blank_setting(v_key, v_values ->> v_key)
       AND (v_key IN ('store_name', 'currency_code') OR NOT pos_private.is_blank_setting(v_key, v_old ->> v_key)) THEN
      v_values := v_values - v_key;
    END IF;
  END LOOP;
  IF pos_private.is_blank_setting('business_activity', v_values ->> 'business_activity') AND v_values ? 'business_activity' THEN
    v_values := v_values || '{"business_activity":null}'::jsonb;
  END IF;

  IF v_values ? 'store_name' AND char_length(btrim(COALESCE(v_values ->> 'store_name', ''))) NOT BETWEEN 1 AND 120 THEN
    RAISE EXCEPTION 'أدخل اسم المتجر';
  END IF;
  IF v_values ? 'currency_code' AND COALESCE(v_values ->> 'currency_code', '') !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'رمز العملة يجب أن يكون ثلاثة أحرف لاتينية';
  END IF;
  IF v_values ? 'invoice_prefix' AND COALESCE(v_values ->> 'invoice_prefix', '') !~ '^[A-Z0-9-]{1,12}$' THEN
    RAISE EXCEPTION 'بادئة رقم الفاتورة غير صالحة';
  END IF;
  IF v_values ? 'barcode_prefix' AND COALESCE(v_values ->> 'barcode_prefix', '') !~ '^[0-9A-Z]{1,8}$' THEN
    RAISE EXCEPTION 'بادئة الباركود غير صالحة';
  END IF;
  IF char_length(COALESCE(v_values ->> 'business_activity', '')) > 60 THEN
    RAISE EXCEPTION 'نشاط المحل يجب ألا يتجاوز 60 حرفًا';
  END IF;
  IF COALESCE(v_values ->> 'logo_url', 'https://') !~ '^(https?://|/)' THEN
    RAISE EXCEPTION 'رابط الشعار غير صالح';
  END IF;

  BEGIN
    PERFORM pos_private.patch_settings(v_values);
  EXCEPTION WHEN check_violation OR not_null_violation OR data_exception THEN
    RAISE EXCEPTION 'إحدى قيم الإعدادات خارج الحدود المسموحة';
  END;

  -- Only after the values above were stored, and in the same transaction. Never cleared here.
  IF p_payload -> 'setup_completed' = 'true'::jsonb THEN
    UPDATE public.store_settings SET setup_completed = true WHERE id::text = 'default' AND setup_completed IS NOT TRUE;
  END IF;

  IF v_values <> '{}'::jsonb THEN
    PERFORM pos_private.audit('settings_update', 'store_settings', v_old ->> 'id',
      (SELECT jsonb_object_agg(k, v_old -> k) FROM jsonb_object_keys(v_values) k), v_values);
  END IF;
  SELECT updated_at INTO v_updated FROM public.store_settings WHERE id::text = 'default';
  RETURN jsonb_build_object('ok', true, 'id', 'default', 'updated_at', v_updated);
END;
$$;
COMMENT ON FUNCTION public.upsert_store_settings_sync(jsonb) IS 'pos2_compat';

CREATE OR REPLACE FUNCTION pos_private.store_snapshot()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT jsonb_build_object('store_name', COALESCE(NULLIF(btrim(store_name), ''), 'متجر المنظومة'),
    'logo_url', NULLIF(btrim(logo_url), ''), 'activity', business_activity,
    'phone', NULLIF(btrim(phone), ''), 'address', NULLIF(btrim(address), ''), 'receipt_header', receipt_header, 'invoice_header', invoice_header,
    'receipt_footer', receipt_footer, 'invoice_footer', COALESCE(NULLIF(btrim(invoice_footer), ''), receipt_footer),
    'tax_rate', CASE WHEN tax_enabled THEN COALESCE(tax_rate, 0) ELSE 0 END)
  FROM public.store_settings WHERE id::text = 'default';
$$;

CREATE OR REPLACE FUNCTION pos_private.freeze(p_type text, p_key text, p_snapshot jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_snapshot jsonb;
BEGIN
  INSERT INTO public.document_store_snapshots (document_type, document_key, store_snapshot, created_by)
  VALUES (p_type, p_key, COALESCE(p_snapshot, pos_private.store_snapshot()), public.pos_actor())
  ON CONFLICT DO NOTHING;
  SELECT store_snapshot INTO v_snapshot FROM public.document_store_snapshots
  WHERE document_type = p_type AND document_key = p_key;
  RETURN v_snapshot;
END;
$$;

CREATE OR REPLACE FUNCTION public.freeze_document_snapshot(p_document_type text, p_document_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM pos_private.actor();
  IF COALESCE(p_document_type, '') NOT IN ('sale', 'refund', 'payment', 'statement')
     OR char_length(COALESCE(p_document_key, '')) NOT BETWEEN 1 AND 120 THEN
    RAISE EXCEPTION 'بيانات المستند غير صالحة';
  END IF;
  RETURN pos_private.freeze(p_document_type, p_document_key);
END;
$$;

CREATE OR REPLACE FUNCTION public.reset_system(p_confirmation text, p_keep_profiles boolean DEFAULT true)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_actor uuid := pos_private.actor(true);
  v_keep boolean := COALESCE(p_keep_profiles, true);
BEGIN
  IF btrim(COALESCE(p_confirmation, '')) <> 'تصفير' THEN
    RAISE EXCEPTION 'كلمة التأكيد غير صحيحة';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('manzuma.setup'));
  TRUNCATE public.document_store_snapshots, public.sale_refund_items, public.sale_refunds, public.payments,
    public.stock_movements, public.expenses, public.sale_items, public.sales, public.purchase_items,
    public.purchases, public.shifts, public.products, public.categories, public.customers, public.suppliers,
    pos_private.sync_operations;
  ALTER SEQUENCE pos_private.sale_invoice_seq RESTART;
  ALTER SEQUENCE pos_private.sale_refund_seq RESTART;
  ALTER SEQUENCE pos_private.purchase_invoice_seq RESTART;
  PERFORM pos_private.patch_settings('{"store_name":"متجر المنظومة","business_activity":null,"logo_url":null,
    "phone":null,"address":null,"currency_code":"LYD","tax_rate":0,"tax_enabled":false,"rounding_rule":"none",
    "low_stock_alert_enabled":false,"low_stock_threshold":5,"receipt_copies":1,"show_sku_on_receipt":false,
    "receipt_header":null,"receipt_footer":"شكرًا لتعاملكم معنا","invoice_header":null,"invoice_footer":null,
    "invoice_prefix":"INV-","barcode_prefix":"200","show_discount_on_invoice":true,"show_tax_on_invoice":false,
    "auto_print_receipt":true,"default_discount_type":"amount","session_lock_minutes":0,"enabled_routes":{},
    "hardware_config":{},"theme_palette":"slate","theme_accent":"#334155","color_mode":"light","setup_completed":false}');
  INSERT INTO pos_private.reset_log (actor_id, keep_profiles) VALUES (v_actor, v_keep);
  IF NOT v_keep THEN
    DELETE FROM public.pos_users WHERE true;
  END IF;
  RETURN jsonb_build_object('ok', true, 'keep_profiles', v_keep);
END;
$$;

-- -----------------------------------------------------------------------------
-- Operation helpers
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION pos_private.claim(p_key text, p_kind text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid := pos_private.actor();
  v_done pos_private.sync_operations;
BEGIN
  IF char_length(COALESCE(p_key, '')) NOT BETWEEN 8 AND 100 THEN
    RAISE EXCEPTION 'مفتاح المزامنة غير صالح';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('manzuma.sync.' || p_key, 0));
  SELECT * INTO v_done FROM pos_private.sync_operations WHERE operation_key = p_key;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_done.kind <> p_kind OR (v_done.actor_id <> v_user AND NOT public.is_admin()) THEN
    RAISE EXCEPTION 'مفتاح المزامنة مستخدم لعملية أخرى' USING ERRCODE = '42501';
  END IF;
  RETURN v_done.result;
END;
$$;

CREATE OR REPLACE FUNCTION pos_private.done(p_key text, p_kind text, p_result jsonb)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  INSERT INTO pos_private.sync_operations (operation_key, kind, actor_id, result)
  VALUES (p_key, p_kind, public.pos_actor(), COALESCE(p_result, '{}'::jsonb)) RETURNING result;
$$;

CREATE OR REPLACE FUNCTION pos_private.to_uuid(p_value text)
RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p_value ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN p_value::uuid END;
$$;

-- Device clocks are trusted only within the last 30 days.
CREATE OR REPLACE FUNCTION pos_private.at(p_at timestamptz)
RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN p_at IS NULL OR p_at > now() OR p_at < now() - interval '30 days' THEN now() ELSE p_at END;
$$;

CREATE OR REPLACE FUNCTION pos_private.num(p_value text, p_error text, p_positive boolean DEFAULT false)
RETURNS numeric LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  v numeric;
BEGIN
  IF COALESCE(btrim(p_value), '') !~ '^-?[0-9]{1,11}(\.[0-9]+)?$' THEN
    RAISE EXCEPTION '%', p_error;
  END IF;
  v := round(p_value::numeric, 3);
  IF v < 0 OR (p_positive AND v = 0) THEN
    RAISE EXCEPTION '%', p_error;
  END IF;
  RETURN v;
END;
$$;

CREATE OR REPLACE FUNCTION pos_private.txt(p_value text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT left(NULLIF(btrim(p_value), ''), 500); $$;

-- Matches normalizeBarcodeInput in src/lib/utils.ts.
CREATE OR REPLACE FUNCTION pos_private.code(p_value text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT NULLIF(upper(regexp_replace(
    translate(COALESCE(p_value, ''), '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789'),
    '[[:space:][:cntrl:]' || U&'\00A0\200B-\200F\202A-\202E\2060\2066-\2069\FEFF' || ']', '', 'g')), '');
$$;

CREATE OR REPLACE FUNCTION pos_private.doc_number(p_prefix text, p_seq regclass)
RETURNS text LANGUAGE sql AS $$
  SELECT p_prefix || lpad(n::text, GREATEST(6, char_length(n::text)), '0') FROM nextval(p_seq) n;
$$;

CREATE OR REPLACE FUNCTION pos_private.move_stock(
  p_product uuid, p_delta numeric, p_type text, p_ref_type text, p_ref uuid, p_notes text,
  p_key text, p_at timestamptz DEFAULT now(), p_opening boolean DEFAULT false
)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_name text;
  v_before numeric;
  v_id uuid := gen_random_uuid();
BEGIN
  SELECT name, COALESCE(stock_qty, 0) INTO v_name, v_before FROM public.products WHERE id = p_product FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'الصنف غير موجود';
  END IF;
  IF p_opening THEN
    v_before := 0;
  ELSE
    IF v_before + p_delta < 0 THEN
      RAISE EXCEPTION 'المخزون غير كافٍ للصنف: %', v_name;
    END IF;
    UPDATE public.products SET stock_qty = v_before + p_delta WHERE id = p_product;
  END IF;
  INSERT INTO public.stock_movements (id, client_sync_id, product_id, movement_type, reason, qty, delta_qty,
    qty_before, qty_after, reference_type, reference_id, notes, created_by, created_at)
  VALUES (v_id, p_key, p_product, p_type, p_type, p_delta, p_delta, v_before, v_before + p_delta,
    p_ref_type, p_ref, p_notes, public.pos_actor(), p_at);
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION pos_private.pay(
  p_id uuid, p_key text, p_amount numeric, p_method text, p_direction text, p_sale uuid, p_purchase uuid,
  p_customer uuid, p_supplier uuid, p_notes text, p_at timestamptz DEFAULT now()
)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  INSERT INTO public.payments (id, client_sync_id, amount, payment_method, method, direction, sale_id, purchase_id,
    customer_id, supplier_id, notes, created_by, created_at)
  VALUES (p_id, p_key, p_amount, p_method, p_method, p_direction, p_sale, p_purchase, p_customer, p_supplier,
    p_notes, public.pos_actor(), p_at);
  PERFORM pos_private.freeze('payment', p_id::text);
  RETURN p_id;
END;
$$;

-- -----------------------------------------------------------------------------
-- Shifts
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.upsert_shift_sync(
  p_client_sync_id text, p_shift_id uuid, p_status text, p_opening_cash numeric DEFAULT 0,
  p_closing_cash numeric DEFAULT NULL, p_notes text DEFAULT NULL, p_occurred_at timestamptz DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid := pos_private.actor();
  v_admin boolean := public.is_admin();
  v_shift public.shifts;
  v_at timestamptz := pos_private.at(p_occurred_at);
  v_cash numeric;
  v_total numeric;
  v_expenses numeric;
  v_expected numeric;
  v_closing numeric;
BEGIN
  IF char_length(COALESCE(p_client_sync_id, '')) NOT BETWEEN 8 AND 100 OR COALESCE(p_status, '') NOT IN ('open', 'closed') THEN
    RAISE EXCEPTION 'بيانات الوردية غير صالحة';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('manzuma.shift.' || v_user::text, 0));

  SELECT * INTO v_shift FROM public.shifts
  WHERE client_sync_id = p_client_sync_id OR id = p_shift_id LIMIT 1 FOR UPDATE;
  IF v_shift.id IS NOT NULL AND v_shift.cashier_id IS DISTINCT FROM v_user AND NOT v_admin THEN
    RAISE EXCEPTION 'لا يمكن تعديل وردية مستخدم آخر' USING ERRCODE = '42501';
  END IF;

  IF p_status = 'open' THEN
    IF v_shift.id IS NULL THEN
      v_cash := pos_private.num(p_opening_cash::text, 'أدخل رصيد افتتاح صالحًا');
      -- A shift already open on another device is reused.
      SELECT * INTO v_shift FROM public.shifts WHERE cashier_id = v_user AND status = 'open' LIMIT 1 FOR UPDATE;
      IF v_shift.id IS NULL THEN
        INSERT INTO public.shifts (id, client_sync_id, cashier_id, opened_by, status, opening_cash, opened_at, updated_at)
        VALUES (COALESCE(p_shift_id, gen_random_uuid()), p_client_sync_id, v_user, v_user, 'open', v_cash, v_at, now())
        RETURNING * INTO v_shift;
      END IF;
    END IF;
    RETURN jsonb_build_object('shift_id', v_shift.id, 'status', v_shift.status, 'opened_at', v_shift.opened_at);
  END IF;

  IF v_shift.id IS NULL THEN
    RAISE EXCEPTION 'الوردية غير موجودة';
  END IF;
  IF v_shift.status <> 'closed' THEN
    v_closing := pos_private.num(p_closing_cash::text, 'أدخل نقد الإغلاق الفعلي');
    SELECT COALESCE(sum(paid_amount) FILTER (WHERE payment_method IN ('cash', 'mixed')), 0), COALESCE(sum(total), 0)
    INTO v_cash, v_total FROM public.sales
    WHERE shift_id = v_shift.id AND status NOT IN ('void', 'draft');
    SELECT COALESCE(sum(amount), 0) INTO v_expenses FROM public.expenses WHERE shift_id = v_shift.id;
    v_expected := round(COALESCE(v_shift.opening_cash, 0) + v_cash - v_expenses, 3);
    UPDATE public.shifts SET status = 'closed', closing_cash = v_closing, expected_cash = v_expected,
      difference = v_closing - v_expected, sales_total = v_total, closed_by = v_user,
      closed_at = GREATEST(v_at, opened_at), notes = COALESCE(pos_private.txt(p_notes), notes)
    WHERE id = v_shift.id RETURNING * INTO v_shift;
    PERFORM pos_private.audit('shift_close', 'shift', v_shift.id::text, NULL,
      jsonb_build_object('expected_cash', v_expected, 'closing_cash', v_closing, 'difference', v_shift.difference));
  END IF;
  RETURN jsonb_build_object('shift_id', v_shift.id, 'status', 'closed', 'expected_cash', v_shift.expected_cash,
    'closing_cash', v_shift.closing_cash, 'difference', v_shift.difference, 'sales_total', v_shift.sales_total);
END;
$$;

COMMENT ON FUNCTION public.upsert_shift_sync(text, uuid, text, numeric, numeric, text, timestamptz) IS 'pos2_compat';

CREATE OR REPLACE FUNCTION public.close_shift(p_shift_id uuid, p_closing_cash numeric, p_notes text DEFAULT NULL)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT public.upsert_shift_sync(p_shift_id::text, p_shift_id, 'closed', 0, p_closing_cash, p_notes, now());
$$;

-- -----------------------------------------------------------------------------
-- Sales
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION pos_private.sale_json(s public.sales)
RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object('sale_id', s.id, 'invoice_number', s.invoice_number, 'subtotal', s.subtotal,
    'discount', s.discount, 'tax', s.tax, 'total', s.total, 'paid_amount', s.paid_amount,
    'remaining_amount', s.remaining_amount, 'status', s.status, 'payment_method', s.payment_method);
$$;

-- p_paid NULL means paid in full; p_exact requires payment equal to the total.
CREATE OR REPLACE FUNCTION pos_private.complete_sale(
  p_key text, p_shift uuid, p_customer uuid, p_discount numeric, p_paid numeric, p_method text,
  p_items jsonb, p_snapshot jsonb, p_at timestamptz, p_exact boolean
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid := pos_private.actor();
  v_admin boolean := public.is_admin();
  v_id uuid := COALESCE(pos_private.to_uuid(p_key), gen_random_uuid());
  v_at timestamptz := pos_private.at(p_at);
  v_shift public.shifts;
  v_sale public.sales;
  v_product public.products;
  v_item jsonb;
  v_line record;
  v_lines jsonb := '{}'::jsonb;
  v_pid text;
  v_qty numeric;
  v_price numeric;
  v_subtotal numeric := 0;
  v_discount numeric := pos_private.num(COALESCE(p_discount, 0)::text, 'قيمة الخصم غير صالحة');
  v_total numeric;
  v_paid numeric;
  v_snapshot jsonb;
  v_rate numeric;
  v_prefix text;
BEGIN
  SELECT * INTO v_sale FROM public.sales WHERE idempotency_key = p_key OR client_sync_id = p_key LIMIT 1;
  IF v_sale.id IS NOT NULL THEN
    IF v_sale.cashier_id IS DISTINCT FROM v_user AND NOT v_admin THEN
      RAISE EXCEPTION 'مفتاح المزامنة مستخدم لعملية أخرى' USING ERRCODE = '42501';
    END IF;
    RETURN pos_private.sale_json(v_sale);
  END IF;

  IF COALESCE(p_method, '') NOT IN ('cash', 'card', 'transfer', 'mixed', 'credit') OR (p_exact AND p_method = 'credit') THEN
    RAISE EXCEPTION 'الدفع الفوري يقبل النقد أو البطاقة أو التحويل أو التقسيم فقط';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'يجب إضافة صنف واحد على الأقل';
  END IF;

  SELECT * INTO v_shift FROM public.shifts WHERE id = p_shift FOR SHARE;
  IF v_shift.id IS NULL THEN
    RAISE EXCEPTION 'الوردية غير موجودة';
  END IF;
  IF v_shift.status <> 'open' THEN
    RAISE EXCEPTION 'لا يمكن البيع على وردية مغلقة';
  END IF;
  IF v_shift.cashier_id IS DISTINCT FROM v_user AND NOT v_admin THEN
    RAISE EXCEPTION 'لا يمكن البيع على وردية مستخدم آخر' USING ERRCODE = '42501';
  END IF;
  v_at := GREATEST(v_at, v_shift.opened_at);

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    v_pid := pos_private.to_uuid(v_item ->> 'product_id')::text;
    IF v_pid IS NULL THEN
      RAISE EXCEPTION 'بيانات الأصناف غير صالحة';
    END IF;
    v_qty := pos_private.num(v_item ->> 'qty', 'كمية الصنف يجب أن تكون أكبر من صفر', true);
    v_price := pos_private.num(v_item ->> 'unit_price', 'سعر البيع غير صالح');
    v_lines := v_lines || jsonb_build_object(v_pid, jsonb_build_object(
      'qty', v_qty + COALESCE((v_lines -> v_pid ->> 'qty')::numeric, 0), 'price', v_price));
  END LOOP;

  FOR v_line IN SELECT key::uuid AS pid, (value ->> 'qty')::numeric AS qty, (value ->> 'price')::numeric AS price
                FROM jsonb_each(v_lines) ORDER BY key LOOP
    SELECT * INTO v_product FROM public.products WHERE id = v_line.pid FOR UPDATE;
    IF v_product.id IS NULL THEN
      RAISE EXCEPTION 'الصنف غير موجود';
    END IF;
    IF v_product.is_active IS NOT TRUE THEN
      RAISE EXCEPTION 'لا يمكن بيع صنف غير نشط: %', v_product.name;
    END IF;
    IF COALESCE(v_product.stock_qty, 0) < v_line.qty THEN
      RAISE EXCEPTION 'المخزون غير كافٍ للصنف: %', v_product.name;
    END IF;
    IF v_line.price <> v_product.sale_price THEN
      IF NOT v_admin THEN
        RAISE EXCEPTION 'تعديل سعر البيع متاح للمدير فقط';
      END IF;
      PERFORM pos_private.audit('price_override', 'sale', v_id::text,
        jsonb_build_object('product_id', v_line.pid, 'price', v_product.sale_price),
        jsonb_build_object('product_id', v_line.pid, 'price', v_line.price));
    END IF;
    v_subtotal := v_subtotal + round(v_line.qty * v_line.price, 3);
  END LOOP;

  IF v_discount > v_subtotal THEN
    RAISE EXCEPTION 'الخصم لا يمكن أن يتجاوز المجموع الفرعي';
  END IF;
  v_total := v_subtotal - v_discount;
  v_paid := CASE WHEN p_paid IS NULL THEN v_total ELSE pos_private.num(p_paid::text, 'المبلغ المدفوع غير صالح') END;
  IF p_exact AND v_paid <> v_total THEN
    RAISE EXCEPTION 'إجمالي الفاتورة في قاعدة البيانات لا يطابق المبلغ المحصّل';
  END IF;
  IF v_paid > v_total THEN
    RAISE EXCEPTION 'المبلغ المدفوع لا يمكن أن يتجاوز إجمالي الفاتورة';
  END IF;
  IF (p_method = 'credit' OR v_paid < v_total) AND p_customer IS NULL THEN
    RAISE EXCEPTION 'البيع الآجل أو الجزئي يتطلب تحديد عميل';
  END IF;
  IF p_customer IS NOT NULL THEN
    PERFORM 1 FROM public.customers WHERE id = p_customer AND is_active FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'العميل غير موجود أو غير نشط';
    END IF;
  END IF;

  v_snapshot := pos_private.store_snapshot();
  v_rate := COALESCE((v_snapshot ->> 'tax_rate')::numeric, 0);
  IF jsonb_typeof(p_snapshot) = 'object' AND NULLIF(btrim(p_snapshot ->> 'store_name'), '') IS NOT NULL
     AND octet_length(p_snapshot::text) <= 20000 THEN
    SELECT jsonb_object_agg(key, value) INTO v_snapshot FROM jsonb_each(p_snapshot)
    WHERE key IN ('store_name', 'logo_url', 'activity', 'phone', 'address', 'receipt_header',
                  'invoice_header', 'receipt_footer', 'invoice_footer', 'tax_rate');
    IF jsonb_typeof(v_snapshot -> 'tax_rate') = 'number' THEN
      v_rate := LEAST(1, GREATEST(0, (v_snapshot ->> 'tax_rate')::numeric));
    END IF;
  END IF;
  SELECT COALESCE(NULLIF(btrim(invoice_prefix), ''), 'INV-') INTO v_prefix FROM public.store_settings WHERE id::text = 'default';

  INSERT INTO public.sales (id, idempotency_key, client_sync_id, invoice_number, customer_id, shift_id, cashier_id,
    subtotal, discount, tax, total, paid_amount, remaining_amount, payment_method, status, store_snapshot, created_at)
  VALUES (v_id, p_key, p_key, pos_private.doc_number(COALESCE(v_prefix, 'INV-'), 'pos_private.sale_invoice_seq'),
    p_customer, p_shift, v_user, v_subtotal, v_discount,
    -- Prices include tax; this is the share contained in the total.
    round(v_total * round(v_rate, 4) / (1 + round(v_rate, 4)), 3),
    v_total, v_paid, v_total - v_paid, p_method,
    CASE WHEN v_paid = v_total THEN 'paid' WHEN v_paid = 0 THEN 'issued' ELSE 'partially_paid' END,
    v_snapshot, v_at)
  RETURNING * INTO v_sale;

  FOR v_line IN SELECT key::uuid AS pid, (value ->> 'qty')::numeric AS qty, (value ->> 'price')::numeric AS price
                FROM jsonb_each(v_lines) ORDER BY key LOOP
    INSERT INTO public.sale_items (id, client_sync_id, sale_id, product_id, qty, unit_price, unit_cost, line_total, total, created_at)
    SELECT gen_random_uuid(), p_key || ':' || v_line.pid, v_id, v_line.pid, v_line.qty, v_line.price,
           COALESCE(cost_price, 0), round(v_line.qty * v_line.price, 3), round(v_line.qty * v_line.price, 3), v_at
    FROM public.products WHERE id = v_line.pid;
    PERFORM pos_private.move_stock(v_line.pid, -v_line.qty, 'sale', 'sale', v_id, NULL, p_key || ':' || v_line.pid, v_at);
  END LOOP;

  IF v_paid > 0 THEN
    PERFORM pos_private.pay(gen_random_uuid(), p_key, v_paid, p_method, 'in', v_id, NULL, p_customer, NULL, NULL, v_at);
  END IF;
  IF v_paid < v_total THEN
    UPDATE public.customers SET balance = COALESCE(balance, 0) + (v_total - v_paid) WHERE id = p_customer;
  END IF;
  IF v_discount > 0 THEN
    PERFORM pos_private.audit('sale_discount', 'sale', v_id::text, NULL, jsonb_build_object('discount', v_discount));
  END IF;
  PERFORM pos_private.freeze('sale', v_id::text, v_snapshot);
  RETURN pos_private.sale_json(v_sale);
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_sale_instant(
  p_idempotency_key text, p_shift_id uuid, p_discount numeric, p_paid_amount numeric, p_payment_method text,
  p_items jsonb, p_customer_id uuid DEFAULT NULL, p_store_snapshot jsonb DEFAULT NULL,
  p_occurred_at timestamptz DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_result jsonb := pos_private.claim(p_idempotency_key, 'sale_complete');
BEGIN
  IF v_result IS NOT NULL THEN
    RETURN v_result;
  END IF;
  IF p_paid_amount IS NULL THEN
    RAISE EXCEPTION 'المبلغ المدفوع غير صالح';
  END IF;
  RETURN pos_private.done(p_idempotency_key, 'sale_complete', pos_private.complete_sale(
    p_idempotency_key, p_shift_id, p_customer_id, p_discount, p_paid_amount, p_payment_method,
    p_items, p_store_snapshot, p_occurred_at, true));
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_sale_instant_keyed(
  p_shift_id uuid, p_discount numeric, p_payment_method text, p_items jsonb,
  p_idempotency_key text, p_customer_id uuid DEFAULT NULL
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_result jsonb := pos_private.claim(p_idempotency_key, 'sale_complete');
BEGIN
  IF v_result IS NOT NULL THEN
    RETURN v_result;
  END IF;
  RETURN pos_private.done(p_idempotency_key, 'sale_complete', pos_private.complete_sale(
    p_idempotency_key, p_shift_id, p_customer_id, p_discount, NULL, p_payment_method, p_items, NULL, NULL, true));
END;
$$;

CREATE OR REPLACE FUNCTION public.complete_sale(
  p_customer_id uuid, p_shift_id uuid, p_discount numeric, p_paid_amount numeric, p_payment_method text, p_items jsonb
)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT pos_private.complete_sale(gen_random_uuid()::text, p_shift_id, p_customer_id, p_discount,
    COALESCE(p_paid_amount, 0), p_payment_method, p_items, NULL, NULL, false);
$$;

-- The whole sale in one object. Totals are recalculated here; a total sent by
-- the client must match. Repeating idempotency_key returns the first sale.
CREATE OR REPLACE FUNCTION public.create_sale_atomic(p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_key text;
  v_result jsonb;
  v_paid numeric;
  v_at timestamptz;
BEGIN
  PERFORM pos_private.actor();
  IF p_payload IS NULL OR jsonb_typeof(p_payload) <> 'object' OR octet_length(p_payload::text) > 200000 THEN
    RAISE EXCEPTION 'بيانات الفاتورة غير صالحة';
  END IF;
  v_key := COALESCE(NULLIF(btrim(p_payload ->> 'idempotency_key'), ''), NULLIF(btrim(p_payload ->> 'client_sync_id'), ''));
  v_result := pos_private.claim(v_key, 'sale_complete');
  IF v_result IS NOT NULL THEN
    RETURN v_result || '{"ok": true, "duplicate": true}'::jsonb;
  END IF;

  IF NULLIF(btrim(p_payload ->> 'customer_id'), '') IS NOT NULL AND pos_private.to_uuid(p_payload ->> 'customer_id') IS NULL THEN
    RAISE EXCEPTION 'العميل غير موجود أو غير نشط';
  END IF;
  v_paid := pos_private.num(COALESCE(p_payload ->> 'paid_amount', p_payload ->> 'total'), 'المبلغ المدفوع غير صالح');
  IF p_payload ->> 'total' IS NOT NULL AND pos_private.num(p_payload ->> 'total', 'إجمالي الفاتورة غير صالح') <> v_paid THEN
    RAISE EXCEPTION 'المبلغ المدفوع لا يطابق إجمالي الفاتورة';
  END IF;
  BEGIN
    v_at := (p_payload ->> 'created_at')::timestamptz;
  EXCEPTION WHEN data_exception THEN
    v_at := NULL;
  END;

  RETURN pos_private.done(v_key, 'sale_complete', pos_private.complete_sale(
    v_key, pos_private.to_uuid(p_payload ->> 'shift_id'), pos_private.to_uuid(p_payload ->> 'customer_id'),
    pos_private.num(COALESCE(p_payload ->> 'discount', '0'), 'قيمة الخصم غير صالحة'), v_paid,
    p_payload ->> 'payment_method', p_payload -> 'items', p_payload -> 'store_snapshot', v_at, true))
    || '{"ok": true, "duplicate": false}'::jsonb;
END;
$$;
COMMENT ON FUNCTION public.create_sale_atomic(jsonb) IS 'pos2_compat';

-- -----------------------------------------------------------------------------
-- Catalog
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION pos_private.save_product(p_id uuid, p_fields jsonb, p_opening text, p_create boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_old public.products;
  v_new public.products;
  v_bad text := 'أدخل أسعارًا وكميات صحيحة';
  v_stock numeric := 0;
BEGIN
  PERFORM pos_private.actor(true);
  IF p_id IS NULL OR jsonb_typeof(p_fields) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'بيانات الصنف غير صالحة';
  END IF;
  SELECT * INTO v_old FROM public.products WHERE id = p_id OR (p_create AND client_sync_id = p_id::text) LIMIT 1 FOR UPDATE;
  IF p_create AND v_old.id IS NOT NULL THEN
    RETURN jsonb_build_object('id', v_old.id);
  END IF;
  IF NOT p_create AND v_old.id IS NULL THEN
    RAISE EXCEPTION 'الصنف غير موجود';
  END IF;

  v_new := v_old;
  IF p_create OR p_fields ? 'name' THEN
    v_new.name := pos_private.txt(p_fields ->> 'name');
    IF v_new.name IS NULL THEN RAISE EXCEPTION 'أدخل اسم المنتج'; END IF;
  END IF;
  IF p_fields ? 'barcode' THEN v_new.barcode := pos_private.code(p_fields ->> 'barcode'); END IF;
  IF p_fields ? 'sku' THEN v_new.sku := pos_private.code(p_fields ->> 'sku'); END IF;
  IF p_fields ? 'category_id' THEN
    v_new.category_id := pos_private.to_uuid(p_fields ->> 'category_id');
    IF NULLIF(p_fields ->> 'category_id', '') IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM public.categories WHERE id = v_new.category_id) THEN
      RAISE EXCEPTION 'التصنيف غير موجود';
    END IF;
  END IF;
  IF p_create OR p_fields ? 'cost_price' THEN
    v_new.cost_price := pos_private.num(COALESCE(p_fields ->> 'cost_price', '0'), v_bad);
  END IF;
  IF p_create OR p_fields ? 'sale_price' OR p_fields ? 'sell_price' THEN
    v_new.sale_price := pos_private.num(COALESCE(p_fields ->> 'sale_price', p_fields ->> 'sell_price'), v_bad);
  END IF;
  IF p_create OR p_fields ? 'wholesale_price' THEN
    v_new.wholesale_price := pos_private.num(COALESCE(p_fields ->> 'wholesale_price', '0'), v_bad);
  END IF;
  IF p_create OR p_fields ? 'min_stock_alert' THEN
    v_new.min_stock_alert := pos_private.num(COALESCE(p_fields ->> 'min_stock_alert', '0'), v_bad);
  END IF;
  IF jsonb_typeof(p_fields -> 'is_active') = 'boolean' THEN v_new.is_active := (p_fields ->> 'is_active')::boolean; END IF;
  IF jsonb_typeof(p_fields -> 'allow_backorder') = 'boolean' THEN v_new.allow_backorder := (p_fields ->> 'allow_backorder')::boolean; END IF;

  IF v_new.barcode IS NOT NULL AND v_new.barcode IS DISTINCT FROM v_old.barcode THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('manzuma.barcode.' || v_new.barcode, 0));
    IF EXISTS (SELECT 1 FROM public.products WHERE pos_private.code(barcode) = v_new.barcode AND id <> p_id) THEN
      RAISE EXCEPTION 'هذا الباركود مستخدم لصنف آخر' USING ERRCODE = '23505';
    END IF;
  END IF;
  IF v_new.sku IS NOT NULL AND v_new.sku IS DISTINCT FROM v_old.sku THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('manzuma.sku.' || v_new.sku, 0));
    IF EXISTS (SELECT 1 FROM public.products WHERE pos_private.code(sku) = v_new.sku AND id <> p_id) THEN
      RAISE EXCEPTION 'رمز الصنف (SKU) مستخدم لصنف آخر' USING ERRCODE = '23505';
    END IF;
  END IF;

  IF p_create THEN
    v_stock := pos_private.num(COALESCE(p_opening, '0'), 'أدخل كمية صحيحة لا تقل عن صفر');
    INSERT INTO public.products (id, client_sync_id, name, barcode, sku, category_id, cost_price, sale_price, sell_price,
      wholesale_price, stock_qty, min_stock_alert, is_active, allow_backorder, created_at, updated_at)
    VALUES (p_id, p_id::text, v_new.name, v_new.barcode, v_new.sku, v_new.category_id, v_new.cost_price, v_new.sale_price,
      v_new.sale_price, v_new.wholesale_price, v_stock, v_new.min_stock_alert, COALESCE(v_new.is_active, true),
      COALESCE(v_new.allow_backorder, false), now(), now());
    IF v_stock > 0 THEN
      PERFORM pos_private.move_stock(p_id, v_stock, 'adjustment', 'opening', p_id, 'رصيد افتتاحي عند إنشاء الصنف',
                                     p_id::text || ':opening', now(), true);
    END IF;
  ELSE
    UPDATE public.products SET name = v_new.name, barcode = v_new.barcode, sku = v_new.sku,
      category_id = v_new.category_id, cost_price = v_new.cost_price, sale_price = v_new.sale_price,
      sell_price = v_new.sale_price, wholesale_price = v_new.wholesale_price, min_stock_alert = v_new.min_stock_alert,
      is_active = v_new.is_active, allow_backorder = v_new.allow_backorder
    WHERE id = p_id RETURNING * INTO v_new;
    PERFORM pos_private.audit('product_update', 'product', p_id::text, to_jsonb(v_old), to_jsonb(v_new));
  END IF;
  RETURN jsonb_build_object('id', p_id);
END;
$$;

CREATE OR REPLACE FUNCTION pos_private.save_category(p_kind text, p_id uuid, p_name text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_name text := pos_private.txt(p_name);
  v_old text;
BEGIN
  PERFORM pos_private.actor(true);
  IF p_id IS NULL THEN RAISE EXCEPTION 'التصنيف غير موجود'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('manzuma.categories'));
  SELECT name INTO v_old FROM public.categories WHERE id = p_id FOR UPDATE;

  IF p_kind = 'category_delete' THEN
    IF v_old IS NOT NULL THEN
      UPDATE public.products SET category_id = NULL WHERE category_id = p_id;
      DELETE FROM public.categories WHERE id = p_id;
      PERFORM pos_private.audit('category_delete', 'category', p_id::text, jsonb_build_object('name', v_old), NULL);
    END IF;
    RETURN jsonb_build_object('id', p_id);
  END IF;
  IF v_name IS NULL THEN RAISE EXCEPTION 'أدخل اسم التصنيف'; END IF;
  IF EXISTS (SELECT 1 FROM public.categories WHERE btrim(name) = v_name AND id <> p_id) THEN
    RAISE EXCEPTION 'اسم التصنيف مستخدم بالفعل' USING ERRCODE = '23505';
  END IF;
  IF p_kind = 'category_create' THEN
    INSERT INTO public.categories (id, name, is_active, updated_at) VALUES (p_id, v_name, true, now())
    ON CONFLICT (id) DO NOTHING;
  ELSIF v_old IS NULL THEN
    RAISE EXCEPTION 'التصنيف غير موجود';
  ELSE
    UPDATE public.categories SET name = v_name WHERE id = p_id;
  END IF;
  RETURN jsonb_build_object('id', p_id);
END;
$$;

CREATE OR REPLACE FUNCTION pos_private.adjust_stock(p_key text, p_product uuid, p_qty text, p_type text, p_notes text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_delta numeric;
  v_id uuid;
  v_move public.stock_movements;
BEGIN
  PERFORM pos_private.actor(true);
  IF COALESCE(btrim(p_qty), '') !~ '^-?[0-9]{1,11}(\.[0-9]+)?$' OR round(p_qty::numeric, 3) = 0 THEN
    RAISE EXCEPTION 'كمية التعديل يجب ألا تساوي صفرًا';
  END IF;
  v_delta := round(p_qty::numeric, 3);
  IF COALESCE(p_type, '') NOT IN ('adjustment', 'sale_return') OR (p_type = 'sale_return' AND v_delta < 0) THEN
    RAISE EXCEPTION 'نوع حركة المخزون غير صالح';
  END IF;
  IF pos_private.txt(p_notes) IS NULL THEN
    RAISE EXCEPTION 'ملاحظة حركة المخزون مطلوبة';
  END IF;
  v_id := pos_private.move_stock(p_product, v_delta, p_type, 'stock_adjustment', NULL, pos_private.txt(p_notes), p_key);
  SELECT * INTO v_move FROM public.stock_movements WHERE id = v_id;
  PERFORM pos_private.audit('stock_adjust', 'product', p_product::text,
    jsonb_build_object('stock_qty', v_move.qty_before), jsonb_build_object('stock_qty', v_move.qty_after), v_move.notes);
  RETURN jsonb_build_object('movement_id', v_id, 'product_id', p_product, 'qty_before', v_move.qty_before,
    'qty_after', v_move.qty_after, 'qty_delta', v_delta, 'movement_type', p_type);
END;
$$;

-- -----------------------------------------------------------------------------
-- Refunds, customers, suppliers, purchases, expenses
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION pos_private.refund_sale(p_key text, p_sale uuid, p_items jsonb, p_notes text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid := pos_private.actor();
  v_id uuid := COALESCE(pos_private.to_uuid(p_key), gen_random_uuid());
  v_sale public.sales;
  v_item public.sale_items;
  v_line jsonb;
  v_rec record;
  v_lines jsonb := '{}'::jsonb;
  v_qty numeric;
  v_done numeric;
  v_subtotal numeric := 0;
  v_discount numeric := 0;
  v_total numeric;
  v_prev_total numeric;
  v_prev_cash numeric;
  v_prev_debt numeric;
  v_left numeric;
  v_full boolean;
  v_debt numeric;
  v_cash numeric;
  v_number text;
  v_status text;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'يجب تحديد صنف واحد على الأقل للمرتجع';
  END IF;
  SELECT * INTO v_sale FROM public.sales WHERE id = p_sale FOR UPDATE;
  IF v_sale.id IS NULL THEN RAISE EXCEPTION 'الفاتورة غير موجودة'; END IF;
  IF v_sale.cashier_id IS DISTINCT FROM v_user AND NOT public.is_admin() THEN
    RAISE EXCEPTION 'لا يمكن إرجاع فاتورة مستخدم آخر' USING ERRCODE = '42501';
  END IF;
  IF v_sale.status IN ('void', 'refunded', 'draft') THEN
    RAISE EXCEPTION 'لا يمكن إرجاع هذه الفاتورة في حالتها الحالية';
  END IF;

  FOR v_line IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    v_qty := pos_private.num(v_line ->> 'qty', 'كمية المرتجع يجب أن تكون أكبر من صفر', true);
    -- Devices may know a line only by its product when the sale was made offline.
    SELECT * INTO v_item FROM public.sale_items
    WHERE sale_id = p_sale AND (id::text = v_line ->> 'sale_item_id' OR product_id::text = v_line ->> 'product_id')
    ORDER BY (id::text = v_line ->> 'sale_item_id') DESC NULLS LAST LIMIT 1;
    IF v_item.id IS NULL THEN RAISE EXCEPTION 'بند الفاتورة غير موجود'; END IF;
    v_lines := v_lines || jsonb_build_object(v_item.id::text, v_qty + COALESCE((v_lines ->> v_item.id::text)::numeric, 0));
  END LOOP;

  FOR v_rec IN SELECT i.*, (l.value)::numeric AS wanted FROM jsonb_each_text(v_lines) l
               JOIN public.sale_items i ON i.id = l.key::uuid LOOP
    SELECT COALESCE(sum(qty), 0) INTO v_done FROM public.sale_refund_items WHERE sale_item_id = v_rec.id;
    IF v_rec.wanted > v_rec.qty - v_done THEN
      RAISE EXCEPTION 'كمية المرتجع تتجاوز الكمية المتبقية القابلة للإرجاع';
    END IF;
    v_subtotal := v_subtotal + round(v_rec.wanted * v_rec.unit_price, 3);
  END LOOP;

  SELECT COALESCE(sum(total), 0), COALESCE(sum(cash_refund), 0), COALESCE(sum(debt_reduction), 0)
  INTO v_prev_total, v_prev_cash, v_prev_debt FROM public.sale_refunds WHERE sale_id = p_sale;
  SELECT NOT EXISTS (
    SELECT 1 FROM public.sale_items i WHERE i.sale_id = p_sale
      AND i.qty > COALESCE((v_lines ->> i.id::text)::numeric, 0)
        + COALESCE((SELECT sum(r.qty) FROM public.sale_refund_items r WHERE r.sale_item_id = i.id), 0)
  ) INTO v_full;

  IF v_sale.subtotal > 0 THEN
    v_discount := LEAST(v_subtotal, round(v_sale.discount * v_subtotal / v_sale.subtotal, 3));
  END IF;
  v_total := v_subtotal - v_discount;
  v_left := v_sale.total - v_prev_total;
  IF v_full OR v_total > v_left THEN
    v_total := LEAST(v_left, v_subtotal);
    v_discount := v_subtotal - v_total;
  END IF;
  IF v_total < 0 THEN RAISE EXCEPTION 'قيمة المرتجع غير صالحة'; END IF;
  v_debt := LEAST(v_total, GREATEST(v_sale.remaining_amount - v_prev_debt, 0));
  v_cash := v_total - v_debt;
  IF v_cash > v_sale.paid_amount - v_prev_cash THEN
    RAISE EXCEPTION 'قيمة المرتجع النقدي تتجاوز المبلغ المدفوع المتبقي';
  END IF;

  v_number := pos_private.doc_number('REF-', 'pos_private.sale_refund_seq');
  INSERT INTO public.sale_refunds (id, client_sync_id, sale_id, refund_number, subtotal, discount, total,
    cash_refund, debt_reduction, notes, created_by)
  VALUES (v_id, p_key, p_sale, v_number, v_subtotal, v_discount, v_total, v_cash, v_debt, pos_private.txt(p_notes), v_user);

  FOR v_rec IN SELECT i.*, (l.value)::numeric AS wanted FROM jsonb_each_text(v_lines) l
               JOIN public.sale_items i ON i.id = l.key::uuid ORDER BY i.product_id LOOP
    INSERT INTO public.sale_refund_items (refund_id, sale_item_id, product_id, qty, unit_price, line_total)
    VALUES (v_id, v_rec.id, v_rec.product_id, v_rec.wanted, v_rec.unit_price, round(v_rec.wanted * v_rec.unit_price, 3));
    PERFORM pos_private.move_stock(v_rec.product_id, v_rec.wanted, 'sale_return', 'sale_refund', v_id,
                                   'مرتجع فاتورة ' || v_sale.invoice_number, p_key || ':' || v_rec.id);
  END LOOP;

  IF v_cash > 0 THEN
    PERFORM pos_private.pay(gen_random_uuid(), p_key, v_cash, v_sale.payment_method, 'out', p_sale, NULL,
                            v_sale.customer_id, NULL, 'مرتجع ' || v_number);
  END IF;
  IF v_debt > 0 AND v_sale.customer_id IS NOT NULL THEN
    UPDATE public.customers SET balance = balance - v_debt WHERE id = v_sale.customer_id;
  END IF;
  v_status := CASE WHEN v_full THEN 'refunded' ELSE 'partial_refund' END;
  UPDATE public.sales SET status = v_status WHERE id = p_sale;
  PERFORM pos_private.freeze('refund', v_id::text);
  PERFORM pos_private.audit('sale_refund', 'sale', p_sale::text, jsonb_build_object('status', v_sale.status),
    jsonb_build_object('status', v_status, 'refund_id', v_id, 'total', v_total), pos_private.txt(p_notes));
  RETURN jsonb_build_object('refund_id', v_id, 'refund_number', v_number, 'sale_id', p_sale, 'subtotal', v_subtotal,
    'discount', v_discount, 'total', v_total, 'cash_refund', v_cash, 'debt_reduction', v_debt, 'status', v_status);
END;
$$;

CREATE OR REPLACE FUNCTION pos_private.save_party(p_table text, p_id uuid, p_fields jsonb, p_create boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_old jsonb;
  v_name text;
  v_label text := CASE WHEN p_table = 'suppliers' THEN 'المورد' ELSE 'العميل' END;
BEGIN
  PERFORM pos_private.actor(p_table = 'suppliers');
  IF p_id IS NULL OR jsonb_typeof(p_fields) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'بيانات % غير صالحة', v_label;
  END IF;
  EXECUTE format('SELECT to_jsonb(t) FROM public.%I t WHERE id = $1 OR ($2 AND client_sync_id = $1::text) LIMIT 1 FOR UPDATE', p_table)
  INTO v_old USING p_id, p_create;
  IF p_create AND v_old IS NOT NULL THEN RETURN jsonb_build_object('id', v_old ->> 'id'); END IF;
  IF NOT p_create AND v_old IS NULL THEN RAISE EXCEPTION '% غير موجود', v_label; END IF;
  v_name := CASE WHEN p_create OR p_fields ? 'name' THEN pos_private.txt(p_fields ->> 'name') ELSE v_old ->> 'name' END;
  IF v_name IS NULL THEN RAISE EXCEPTION 'أدخل اسم %', v_label; END IF;

  IF p_create THEN
    EXECUTE format('INSERT INTO public.%I (id, client_sync_id, name, phone, address, notes, balance, is_active, updated_at)
                    VALUES ($1, $1::text, $2, $3, $4, $5, 0, $6, now())', p_table)
    USING p_id, v_name, pos_private.txt(p_fields ->> 'phone'), pos_private.txt(p_fields ->> 'address'),
          pos_private.txt(p_fields ->> 'notes'), COALESCE(p_fields -> 'is_active', 'true'::jsonb) <> 'false'::jsonb;
  ELSE
    EXECUTE format('UPDATE public.%I SET name = $2, phone = $3, address = $4, notes = $5, is_active = $6 WHERE id = $1', p_table)
    USING p_id, v_name,
      CASE WHEN p_fields ? 'phone' THEN pos_private.txt(p_fields ->> 'phone') ELSE v_old ->> 'phone' END,
      CASE WHEN p_fields ? 'address' THEN pos_private.txt(p_fields ->> 'address') ELSE v_old ->> 'address' END,
      CASE WHEN p_fields ? 'notes' THEN pos_private.txt(p_fields ->> 'notes') ELSE v_old ->> 'notes' END,
      CASE WHEN jsonb_typeof(p_fields -> 'is_active') = 'boolean' THEN (p_fields ->> 'is_active')::boolean
           ELSE (v_old ->> 'is_active')::boolean END;
  END IF;
  RETURN jsonb_build_object('id', p_id);
END;
$$;

-- Settles a customer or supplier balance against the oldest open documents.
CREATE OR REPLACE FUNCTION pos_private.settle(p_key text, p_party text, p_id uuid, p_amount text, p_method text, p_note text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_supplier boolean := p_party = 'supplier';
  v_parties text := p_party || 's';
  v_docs text := CASE WHEN p_party = 'supplier' THEN 'purchases' ELSE 'sales' END;
  v_row jsonb;
  v_amount numeric;
  v_left numeric;
  v_apply numeric;
  v_doc record;
  v_payment uuid := COALESCE(pos_private.to_uuid(p_key), gen_random_uuid());
BEGIN
  PERFORM pos_private.actor(v_supplier);
  v_amount := pos_private.num(p_amount, 'المبلغ يجب أن يكون أكبر من صفر', true);
  IF COALESCE(p_method, '') NOT IN ('cash', 'card', 'transfer') THEN
    RAISE EXCEPTION 'طريقة الدفع غير صالحة';
  END IF;
  EXECUTE format('SELECT to_jsonb(t) FROM public.%I t WHERE id = $1 FOR UPDATE', v_parties) INTO v_row USING p_id;
  IF v_row IS NULL THEN
    RAISE EXCEPTION '%', CASE WHEN v_supplier THEN 'المورد غير موجود' ELSE 'العميل غير موجود' END;
  END IF;
  IF NOT v_supplier AND (v_row ->> 'is_active')::boolean IS FALSE THEN
    RAISE EXCEPTION 'لا يمكن التحصيل من عميل غير نشط';
  END IF;
  IF v_amount > COALESCE((v_row ->> 'balance')::numeric, 0) THEN
    RAISE EXCEPTION '%', CASE WHEN v_supplier THEN 'مبلغ السداد يتجاوز رصيد المورد الحالي' ELSE 'مبلغ التحصيل يتجاوز رصيد العميل الحالي' END;
  END IF;

  PERFORM pos_private.pay(v_payment, p_key, v_amount, p_method, CASE WHEN v_supplier THEN 'out' ELSE 'in' END, NULL, NULL,
    CASE WHEN v_supplier THEN NULL ELSE p_id END, CASE WHEN v_supplier THEN p_id END, pos_private.txt(p_note));
  EXECUTE format('UPDATE public.%I SET balance = balance - $2 WHERE id = $1', v_parties) USING p_id, v_amount;

  v_left := v_amount;
  FOR v_doc IN EXECUTE format(
    'SELECT id, remaining_amount FROM public.%I WHERE %I = $1 AND remaining_amount > 0
     AND status NOT IN (''void'', ''draft'', ''refunded'') ORDER BY created_at, id FOR UPDATE', v_docs, p_party || '_id')
  USING p_id LOOP
    EXIT WHEN v_left <= 0;
    v_apply := LEAST(v_left, v_doc.remaining_amount);
    EXECUTE format('UPDATE public.%I SET paid_amount = paid_amount + $2, remaining_amount = remaining_amount - $2,
                    status = CASE WHEN remaining_amount - $2 = 0 THEN ''paid'' ELSE ''partially_paid'' END WHERE id = $1', v_docs)
    USING v_doc.id, v_apply;
    v_left := v_left - v_apply;
  END LOOP;

  RETURN jsonb_build_object('payment_id', v_payment, p_party || '_id', p_id, 'amount', v_amount,
    'balance', (v_row ->> 'balance')::numeric - v_amount, 'payment_method', p_method);
END;
$$;

CREATE OR REPLACE FUNCTION pos_private.complete_purchase(
  p_key text, p_supplier uuid, p_paid text, p_method text, p_items jsonb, p_at timestamptz
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid := pos_private.actor(true);
  v_id uuid := COALESCE(pos_private.to_uuid(p_key), gen_random_uuid());
  v_at timestamptz := pos_private.at(p_at);
  v_number text;
  v_item jsonb;
  v_pid uuid;
  v_qty numeric;
  v_cost numeric;
  v_line numeric;
  v_total numeric := 0;
  v_paid numeric := pos_private.num(COALESCE(p_paid, '0'), 'المبلغ المدفوع غير صالح');
  v_index integer := 0;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'أضف صنفًا واحدًا على الأقل';
  END IF;
  IF COALESCE(p_method, '') NOT IN ('cash', 'card', 'transfer', 'credit', 'mixed') THEN
    RAISE EXCEPTION 'طريقة دفع الشراء غير صالحة';
  END IF;
  IF p_supplier IS NOT NULL THEN
    PERFORM 1 FROM public.suppliers WHERE id = p_supplier AND is_active FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'المورد غير موجود أو غير نشط'; END IF;
  END IF;

  v_number := pos_private.doc_number('PUR-', 'pos_private.purchase_invoice_seq');
  INSERT INTO public.purchases (id, client_sync_id, invoice_number, supplier_id, created_by, subtotal, total,
    paid_amount, remaining_amount, payment_method, status, created_at)
  VALUES (v_id, p_key, v_number, p_supplier, v_user, 0, 0, 0, 0, p_method, 'issued', v_at);

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items) ORDER BY value ->> 'product_id' LOOP
    v_index := v_index + 1;
    v_pid := pos_private.to_uuid(v_item ->> 'product_id');
    v_qty := pos_private.num(v_item ->> 'qty', 'كمية الشراء غير صالحة', true);
    v_cost := pos_private.num(v_item ->> 'unit_cost', 'تكلفة الشراء غير صالحة');
    v_line := round(v_qty * v_cost, 3);
    v_total := v_total + v_line;
    PERFORM pos_private.move_stock(v_pid, v_qty, 'purchase', 'purchase', v_id, 'توريد مشتريات', p_key || ':' || v_index, v_at);
    UPDATE public.products SET cost_price = v_cost WHERE id = v_pid;
    INSERT INTO public.purchase_items (purchase_id, product_id, qty, unit_cost, line_total, created_at)
    VALUES (v_id, v_pid, v_qty, v_cost, v_line, v_at);
  END LOOP;

  IF v_paid > v_total THEN RAISE EXCEPTION 'المبلغ المدفوع غير صالح'; END IF;
  IF v_paid < v_total AND p_supplier IS NULL THEN RAISE EXCEPTION 'الشراء الآجل يتطلب تحديد مورد'; END IF;

  UPDATE public.purchases SET subtotal = v_total, total = v_total, paid_amount = v_paid,
    remaining_amount = v_total - v_paid,
    status = CASE WHEN v_paid = v_total THEN 'paid' WHEN v_paid = 0 THEN 'issued' ELSE 'partially_paid' END
  WHERE id = v_id;
  IF v_paid < v_total THEN
    UPDATE public.suppliers SET balance = COALESCE(balance, 0) + (v_total - v_paid) WHERE id = p_supplier;
  END IF;
  IF v_paid > 0 THEN
    PERFORM pos_private.pay(gen_random_uuid(), p_key, v_paid, p_method, 'out', NULL, v_id, NULL, p_supplier, 'دفعة مشتريات', v_at);
  END IF;
  RETURN jsonb_build_object('purchase_id', v_id, 'invoice_number', v_number, 'total', v_total,
    'paid_amount', v_paid, 'remaining_amount', v_total - v_paid);
END;
$$;

CREATE OR REPLACE FUNCTION pos_private.add_expense(p_id uuid, p jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user uuid := pos_private.actor();
  v_category text := pos_private.txt(COALESCE(p ->> 'category', p ->> 'title'));
  v_amount numeric := pos_private.num(p ->> 'amount', 'أدخل مبلغ مصروف أكبر من صفر', true);
  v_shift public.shifts;
BEGIN
  IF p_id IS NULL THEN RAISE EXCEPTION 'بيانات المصروف غير صالحة'; END IF;
  IF v_category IS NULL THEN RAISE EXCEPTION 'أدخل تصنيف المصروف'; END IF;
  IF EXISTS (SELECT 1 FROM public.expenses WHERE id = p_id OR client_sync_id = p_id::text) THEN
    RETURN jsonb_build_object('id', p_id);
  END IF;
  IF NULLIF(p ->> 'shift_id', '') IS NOT NULL THEN
    SELECT * INTO v_shift FROM public.shifts WHERE id = pos_private.to_uuid(p ->> 'shift_id') FOR SHARE;
    IF v_shift.id IS NULL THEN RAISE EXCEPTION 'الوردية غير موجودة'; END IF;
    IF NOT public.is_admin() AND (v_shift.status <> 'open' OR v_shift.cashier_id IS DISTINCT FROM v_user) THEN
      RAISE EXCEPTION 'لا يمكن تسجيل مصروف على هذه الوردية' USING ERRCODE = '42501';
    END IF;
  END IF;
  INSERT INTO public.expenses (id, client_sync_id, category, title, amount, notes, shift_id, created_by, created_at)
  VALUES (p_id, p_id::text, v_category, v_category, v_amount, pos_private.txt(p ->> 'notes'), v_shift.id, v_user,
          pos_private.at((p ->> 'created_at')::timestamptz));
  RETURN jsonb_build_object('id', p_id);
END;
$$;

-- -----------------------------------------------------------------------------
-- Entry points
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.sync_operation(p_key text, p_kind text, p_payload jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_result jsonb;
  p jsonb := p_payload;
  v_id uuid;
BEGIN
  -- Tells devices that every kind of operation is accepted here.
  IF p_kind = 'probe' THEN
    RETURN '{"ok": true, "all_operations": true}'::jsonb;
  END IF;
  v_result := pos_private.claim(p_key, p_kind);
  IF v_result IS NOT NULL THEN
    RETURN v_result;
  END IF;
  IF p IS NULL OR jsonb_typeof(p) <> 'object' THEN
    RAISE EXCEPTION 'بيانات العملية غير صالحة';
  END IF;
  v_id := pos_private.to_uuid(p ->> 'id');

  CASE p_kind
  WHEN 'product_create' THEN v_result := pos_private.save_product(v_id, p -> 'fields', p ->> 'opening_stock', true);
  WHEN 'product_update' THEN v_result := pos_private.save_product(v_id, p -> 'fields', NULL, false);
  WHEN 'category_create', 'category_rename', 'category_delete' THEN
    v_result := pos_private.save_category(p_kind, v_id, p ->> 'name');
  WHEN 'stock_adjust' THEN
    v_result := pos_private.adjust_stock(p_key, pos_private.to_uuid(p ->> 'product_id'), p ->> 'qty', p ->> 'type', p ->> 'notes');
  WHEN 'sale_refund' THEN
    v_result := pos_private.refund_sale(p_key, pos_private.to_uuid(p ->> 'sale_id'), p -> 'items', p ->> 'notes');
  WHEN 'customer_create', 'customer_update' THEN
    v_result := pos_private.save_party('customers', v_id, p -> 'fields', p_kind = 'customer_create');
  WHEN 'supplier_create', 'supplier_update' THEN
    v_result := pos_private.save_party('suppliers', v_id, p -> 'fields', p_kind = 'supplier_create');
  WHEN 'customer_payment' THEN
    v_result := pos_private.settle(p_key, 'customer', pos_private.to_uuid(p ->> 'customer_id'), p ->> 'amount', p ->> 'payment_method', p ->> 'note');
  WHEN 'supplier_payment' THEN
    v_result := pos_private.settle(p_key, 'supplier', pos_private.to_uuid(p ->> 'supplier_id'), p ->> 'amount', p ->> 'payment_method', p ->> 'note');
  WHEN 'purchase_complete' THEN
    v_result := pos_private.complete_purchase(p_key, pos_private.to_uuid(p ->> 'supplier_id'), p ->> 'paid_amount',
                                              p ->> 'payment_method', p -> 'items', (p ->> 'created_at')::timestamptz);
  WHEN 'expense_create' THEN v_result := pos_private.add_expense(v_id, p);
  ELSE
    RAISE EXCEPTION 'نوع العملية غير معروف';
  END CASE;
  RETURN pos_private.done(p_key, p_kind, v_result);
END;
$$;

-- Direct entry points used when a browser has no local storage.
CREATE OR REPLACE FUNCTION public.adjust_stock(p_product_id uuid, p_qty_delta numeric, p_movement_type text, p_notes text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT pos_private.adjust_stock(gen_random_uuid()::text, p_product_id, p_qty_delta::text, p_movement_type, p_notes);
$$;
CREATE OR REPLACE FUNCTION public.refund_sale(p_sale_id uuid, p_items jsonb, p_notes text DEFAULT NULL)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT pos_private.refund_sale(gen_random_uuid()::text, p_sale_id, p_items, p_notes);
$$;
CREATE OR REPLACE FUNCTION public.record_customer_payment(p_customer_id uuid, p_amount numeric, p_payment_method text, p_note text DEFAULT NULL)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT pos_private.settle(gen_random_uuid()::text, 'customer', p_customer_id, p_amount::text, p_payment_method, p_note);
$$;
CREATE OR REPLACE FUNCTION public.record_supplier_payment(p_supplier_id uuid, p_amount numeric, p_payment_method text, p_note text DEFAULT NULL)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT pos_private.settle(gen_random_uuid()::text, 'supplier', p_supplier_id, p_amount::text, p_payment_method, p_note);
$$;
CREATE OR REPLACE FUNCTION public.complete_purchase(p_supplier_id uuid, p_paid_amount numeric, p_payment_method text, p_items jsonb)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT pos_private.complete_purchase(gen_random_uuid()::text, p_supplier_id, p_paid_amount::text, p_payment_method, p_items, now());
$$;

-- -----------------------------------------------------------------------------
-- Access: clients read through policies and write only through the functions
-- -----------------------------------------------------------------------------

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT tablename, policyname FROM pg_policies
    WHERE schemaname = 'public' AND tablename IN ('store_settings', 'pos_users', 'profiles', 'categories', 'products',
      'customers', 'suppliers', 'shifts', 'sales', 'sale_items', 'sale_refunds', 'sale_refund_items', 'purchases',
      'purchase_items', 'expenses', 'payments', 'stock_movements', 'document_store_snapshots', 'audit_log', 'sync_signals')
  LOOP
    EXECUTE format('DROP POLICY %I ON public.%I', r.policyname, r.tablename);
  END LOOP;

  FOR r IN SELECT * FROM (VALUES
    ('pos_users', NULL),
    ('store_settings', '(SELECT public.is_staff())'),
    ('profiles', '(SELECT public.is_admin()) OR id = (SELECT public.pos_actor())'),
    ('categories', '(SELECT public.is_admin()) OR ((SELECT public.is_staff()) AND is_active)'),
    ('products', '(SELECT public.is_admin()) OR ((SELECT public.is_staff()) AND is_active)'),
    ('customers', '(SELECT public.is_admin()) OR ((SELECT public.is_staff()) AND is_active)'),
    ('suppliers', '(SELECT public.is_admin())'),
    ('purchases', '(SELECT public.is_admin())'),
    ('purchase_items', '(SELECT public.is_admin())'),
    ('audit_log', '(SELECT public.is_admin())'),
    ('shifts', '(SELECT public.is_admin()) OR cashier_id = (SELECT public.pos_actor())'),
    ('sales', '(SELECT public.is_admin()) OR cashier_id = (SELECT public.pos_actor())'),
    ('expenses', '(SELECT public.is_admin()) OR created_by = (SELECT public.pos_actor())'),
    ('sale_items', 'EXISTS (SELECT 1 FROM public.sales s WHERE s.id = sale_id)'),
    ('sale_refunds', 'EXISTS (SELECT 1 FROM public.sales s WHERE s.id = sale_id)'),
    ('sale_refund_items', 'EXISTS (SELECT 1 FROM public.sale_refunds f WHERE f.id = refund_id)'),
    ('payments', '(SELECT public.is_admin()) OR ((SELECT public.is_staff()) AND (customer_id IS NOT NULL OR EXISTS (SELECT 1 FROM public.sales s WHERE s.id = sale_id)))'),
    ('stock_movements', '(SELECT public.is_admin()) OR created_by = (SELECT public.pos_actor())'),
    ('document_store_snapshots', '(SELECT public.is_staff())'),
    ('sync_signals', 'true')
  ) AS t(tbl, rule) LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', r.tbl);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', r.tbl);
    IF r.rule IS NOT NULL THEN
      EXECUTE format('GRANT SELECT ON public.%I TO anon, authenticated', r.tbl);
      EXECUTE format('CREATE POLICY compat_select ON public.%I FOR SELECT TO anon, authenticated USING (%s)', r.tbl, r.rule);
    END IF;
  END LOOP;
END
$$;

-- -----------------------------------------------------------------------------
-- Logo storage and Realtime
-- -----------------------------------------------------------------------------

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('store-assets', 'store-assets', true, 1048576, ARRAY['image/jpeg', 'image/png', 'image/webp'])
ON CONFLICT (id) DO UPDATE SET public = true, file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

CREATE OR REPLACE FUNCTION public.create_pos_logo_ticket(p_extension text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_path text;
BEGIN
  PERFORM pos_private.actor(true);
  IF COALESCE(p_extension, '') NOT IN ('jpg', 'png', 'webp') THEN
    RAISE EXCEPTION 'نوع ملف الشعار غير مدعوم';
  END IF;
  DELETE FROM pos_private.logo_tickets WHERE expires_at < now();
  v_path := 'logo/' || gen_random_uuid()::text || '.' || p_extension;
  INSERT INTO pos_private.logo_tickets (path) VALUES (v_path);
  RETURN v_path;
END;
$$;

CREATE OR REPLACE FUNCTION public.pos_logo_ticket_valid(p_path text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM pos_private.logo_tickets WHERE path = p_path AND expires_at > now());
$$;

DROP POLICY IF EXISTS store_assets_ticket_insert ON storage.objects;
CREATE POLICY store_assets_ticket_insert ON storage.objects FOR INSERT TO anon, authenticated
  WITH CHECK (bucket_id = 'store-assets' AND public.pos_logo_ticket_valid(name));

DO $$
DECLARE
  v_fn regprocedure;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime'
                     AND schemaname = 'public' AND tablename = 'sync_signals') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.sync_signals;
  END IF;

  FOR v_fn IN
    SELECT oid::regprocedure FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN (
      'pos_actor', 'is_staff', 'is_admin', 'has_pos_users', 'authenticate_pos_user', 'list_pos_users',
      'create_pos_user', 'update_pos_user', 'end_pos_session', 'get_setup_status', 'get_public_store_branding',
      'upsert_store_settings_sync', 'freeze_document_snapshot', 'reset_system', 'upsert_shift_sync', 'close_shift',
      'create_sale_atomic', 'complete_sale_instant', 'complete_sale_instant_keyed', 'complete_sale', 'sync_operation', 'adjust_stock',
      'refund_sale', 'record_customer_payment', 'record_supplier_payment', 'complete_purchase',
      'create_pos_logo_ticket', 'pos_logo_ticket_valid')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', v_fn);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO anon, authenticated, service_role', v_fn);
  END LOOP;
END
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA pos_private FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL TABLES IN SCHEMA pos_private FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
