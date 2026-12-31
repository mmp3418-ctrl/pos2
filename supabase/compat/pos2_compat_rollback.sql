-- Undoes pos2_compat.sql: restores the original login functions and the
-- direct table access the compact schema had. Recorded data, added columns and
-- added tables are kept, so re-running pos2_compat.sql brings everything back.
-- Warning: this reopens direct access with the public key, as before the upgrade.

BEGIN;

DROP POLICY IF EXISTS store_assets_ticket_insert ON storage.objects;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT t.tgname, t.tgrelid::regclass AS rel FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    WHERE c.relnamespace = 'public'::regnamespace AND t.tgname LIKE 'compat_%'
  LOOP
    EXECUTE format('DROP TRIGGER %I ON %s', r.tgname, r.rel);
  END LOOP;

  FOR r IN SELECT tablename FROM pg_policies WHERE schemaname = 'public' AND policyname = 'compat_select' LOOP
    EXECUTE format('DROP POLICY compat_select ON public.%I', r.tablename);
  END LOOP;

  FOR r IN
    SELECT con.conrelid::regclass AS rel, con.conname FROM pg_constraint con
    WHERE con.connamespace = 'public'::regnamespace AND con.contype = 'c' AND con.conname LIKE 'compat_%'
  LOOP
    EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.rel, r.conname);
  END LOOP;

  FOR r IN
    SELECT oid::regprocedure AS signature FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN (
      'pos_actor', 'is_staff', 'is_admin', 'has_pos_users', 'authenticate_pos_user', 'list_pos_users',
      'create_pos_user', 'update_pos_user', 'end_pos_session', 'get_setup_status', 'get_public_store_branding',
      'upsert_store_settings_sync', 'freeze_document_snapshot', 'reset_system', 'upsert_shift_sync', 'close_shift',
      'create_sale_atomic', 'complete_sale_instant', 'complete_sale_instant_keyed', 'complete_sale', 'sync_operation', 'adjust_stock',
      'refund_sale', 'record_customer_payment', 'record_supplier_payment', 'complete_purchase',
      'create_pos_logo_ticket', 'pos_logo_ticket_valid')
  LOOP
    EXECUTE format('DROP FUNCTION %s', r.signature);
  END LOOP;

  FOR r IN
    SELECT oid::regprocedure AS signature FROM pg_proc WHERE pronamespace = 'pos_private'::regnamespace
      AND proname IN ('authenticate_pos_user', 'create_pos_user', 'list_pos_users', 'update_pos_user', 'has_pos_users',
                      'upsert_store_settings_sync', 'upsert_shift_sync', 'create_sale_atomic')
  LOOP
    EXECUTE format('ALTER FUNCTION %s SET SCHEMA public', r.signature);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO anon, authenticated', r.signature);
  END LOOP;

  FOR r IN
    SELECT unnest(ARRAY['store_settings', 'pos_users', 'categories', 'products', 'customers', 'suppliers', 'shifts',
                        'sales', 'sale_items', 'purchases', 'expenses', 'payments', 'stock_movements']) AS tbl
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO anon, authenticated', r.tbl);
    EXECUTE format('DROP POLICY IF EXISTS compat_rollback_access ON public.%I', r.tbl);
    EXECUTE format('CREATE POLICY compat_rollback_access ON public.%I FOR ALL TO anon, authenticated USING (true) WITH CHECK (true)', r.tbl);
  END LOOP;
END
$$;

DROP INDEX IF EXISTS public.compat_shifts_one_open;
REVOKE ALL ON public.sync_signals FROM anon, authenticated;
-- Clients treat this column as the sign that the setup functions exist.
ALTER TABLE public.store_settings DROP COLUMN IF EXISTS setup_recreate_admin;
DROP SCHEMA IF EXISTS pos_private CASCADE;

NOTIFY pgrst, 'reload schema';

COMMIT;
