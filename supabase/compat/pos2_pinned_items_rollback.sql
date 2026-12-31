-- Removes the pinned quick items from the compact schema. The POS keeps pins on each device.

BEGIN;

DROP FUNCTION IF EXISTS public.save_pinned_pos_items(jsonb);
DROP FUNCTION IF EXISTS public.list_pinned_pos_items();
DROP TABLE IF EXISTS public.pinned_pos_items;

NOTIFY pgrst, 'reload schema';

COMMIT;
