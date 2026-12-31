-- Store-wide POS pinned items for the full schema. Only product_id and sort_order are stored.
-- Safe to re-run. Rollback: supabase/rollback/022_pinned_pos_items_rollback.sql

BEGIN;

CREATE TABLE IF NOT EXISTS public.pinned_pos_items (
  product_id uuid PRIMARY KEY REFERENCES public.products (id) ON DELETE CASCADE,
  sort_order integer NOT NULL CHECK (sort_order >= 0 AND sort_order < 12),
  updated_at timestamptz NOT NULL DEFAULT timezone('utc', now()),
  updated_by uuid
);

CREATE INDEX IF NOT EXISTS pinned_pos_items_sort_idx ON public.pinned_pos_items (sort_order, product_id);

ALTER TABLE public.pinned_pos_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pinned_pos_items FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.pinned_pos_actor_ok()
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF to_regprocedure('public.pos_session_identity()') IS NOT NULL THEN
    RETURN public.pos_session_identity();
  END IF;
  RETURN auth.role() IN ('authenticated', 'service_role');
END;
$$;

CREATE OR REPLACE FUNCTION public.list_pinned_pos_items()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.pinned_pos_actor_ok() THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول' USING ERRCODE = '42501';
  END IF;
  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object('product_id', i.product_id, 'sort_order', i.sort_order) ORDER BY i.sort_order, i.product_id)
    FROM public.pinned_pos_items i
    JOIN public.products p ON p.id = i.product_id
    WHERE p.is_active
  ), '[]'::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION public.save_pinned_pos_items(p_items jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ids uuid[] := '{}';
  v_id uuid;
  v_item jsonb;
BEGIN
  IF NOT public.pinned_pos_actor_ok() THEN
    RAISE EXCEPTION 'يجب تسجيل الدخول' USING ERRCODE = '42501';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'قائمة المثبتات غير صالحة' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(p_items) > 12 THEN
    RAISE EXCEPTION 'الحد الأقصى للمثبتات 12 صنفًا' USING ERRCODE = '22023';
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
  INSERT INTO public.pinned_pos_items (product_id, sort_order, updated_at)
  SELECT id, (ordinality - 1)::integer, timezone('utc', now())
  FROM unnest(v_ids) WITH ORDINALITY AS t(id, ordinality)
  ON CONFLICT (product_id) DO UPDATE
    SET sort_order = EXCLUDED.sort_order, updated_at = EXCLUDED.updated_at;

  RETURN public.list_pinned_pos_items();
END;
$$;

REVOKE ALL ON FUNCTION public.pinned_pos_actor_ok() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.list_pinned_pos_items() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.save_pinned_pos_items(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.list_pinned_pos_items() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.save_pinned_pos_items(jsonb) TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
