-- Pinned quick items for the POS rail on the compact schema upgraded by pos2_compat.sql.
-- Run pos2_compat.sql first. Sessions there are read with pos_actor(), and the app
-- calls as anon, so access follows the compat policies.
-- Safe to re-run. Rollback: supabase/compat/pos2_pinned_items_rollback.sql

BEGIN;

DO $$
BEGIN
  IF to_regprocedure('public.pos_actor()') IS NULL THEN
    RAISE EXCEPTION 'Run pos2_compat.sql before pos2_pinned_items.sql';
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS public.pinned_pos_items (
  product_id uuid PRIMARY KEY REFERENCES public.products (id) ON DELETE CASCADE,
  sort_order integer NOT NULL CHECK (sort_order >= 0 AND sort_order < 12),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid
);

ALTER TABLE public.pinned_pos_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pinned_pos_items FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.pinned_pos_items TO anon, authenticated;

DROP POLICY IF EXISTS compat_select ON public.pinned_pos_items;
CREATE POLICY compat_select ON public.pinned_pos_items
  FOR SELECT TO anon, authenticated USING ((SELECT public.is_staff()));

CREATE OR REPLACE FUNCTION public.list_pinned_pos_items()
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.is_staff() THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول' USING ERRCODE = '28000';
  END IF;
  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object('product_id', i.product_id, 'sort_order', i.sort_order) ORDER BY i.sort_order, i.product_id)
    FROM public.pinned_pos_items i
    JOIN public.products p ON p.id = i.product_id
    WHERE p.is_active
  ), '[]'::jsonb);
END;
$$;

-- Replaces the whole list. p_items is an array of {"product_id": uuid} in the wanted order.
CREATE OR REPLACE FUNCTION public.save_pinned_pos_items(p_items jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_actor uuid := public.pos_actor();
  v_ids uuid[] := '{}';
  v_id uuid;
  v_item jsonb;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول' USING ERRCODE = '28000';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'قائمة المثبتات غير صالحة';
  END IF;
  IF jsonb_array_length(p_items) > 12 THEN
    RAISE EXCEPTION 'الحد الأقصى للمثبتات 12 صنفًا';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('pinned_pos_items'));

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    BEGIN
      v_id := (v_item ->> 'product_id')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
      v_id := NULL;
    END;
    IF v_id IS NOT NULL AND NOT v_id = ANY (v_ids)
       AND EXISTS (SELECT 1 FROM public.products WHERE id = v_id AND is_active) THEN
      v_ids := v_ids || v_id;
    END IF;
  END LOOP;

  DELETE FROM public.pinned_pos_items WHERE NOT product_id = ANY (v_ids);
  INSERT INTO public.pinned_pos_items (product_id, sort_order, updated_at, updated_by)
  SELECT id, (ordinality - 1)::integer, now(), v_actor
  FROM unnest(v_ids) WITH ORDINALITY AS t(id, ordinality)
  ON CONFLICT (product_id) DO UPDATE
    SET sort_order = EXCLUDED.sort_order, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by;

  RETURN public.list_pinned_pos_items();
END;
$$;

REVOKE ALL ON FUNCTION public.list_pinned_pos_items() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.save_pinned_pos_items(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.list_pinned_pos_items() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.save_pinned_pos_items(jsonb) TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
