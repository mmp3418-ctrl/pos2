/** Pinned products are kept by id and order only; names, prices and stock always come from the catalog. */
export type PinnedRef = { product_id: string; sort_order: number };

export const PINNED_LIMIT = 12;

const PRODUCT_ID = /^[A-Za-z0-9_-]{1,64}$/;

export const isPinned = (refs: readonly PinnedRef[], productId: string) => refs.some((ref) => ref.product_id === productId);

function ordered(ids: readonly string[]): PinnedRef[] {
  return ids.map((product_id, sort_order) => ({ product_id, sort_order }));
}

/** Drops malformed entries and duplicates, then renumbers from zero. */
export function normalizePinned(value: unknown): PinnedRef[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  const rows = value
    .flatMap((entry: unknown, index) => {
      const row = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
      const id = row.product_id;
      return typeof id === "string" && PRODUCT_ID.test(id) ? [{ id, order: typeof row.sort_order === "number" ? row.sort_order : index }] : [];
    })
    .sort((a, b) => a.order - b.order);
  const ids: string[] = [];
  for (const row of rows) {
    if (!seen.has(row.id) && ids.length < PINNED_LIMIT) {
      seen.add(row.id);
      ids.push(row.id);
    }
  }
  return ordered(ids);
}

export type PinResult = { refs: PinnedRef[]; error: string | null };

export function pinProduct(refs: readonly PinnedRef[], productId: string): PinResult {
  if (isPinned(refs, productId)) {
    return { refs: [...refs], error: null };
  }
  if (!PRODUCT_ID.test(productId)) {
    return { refs: [...refs], error: "تعذر تثبيت هذا الصنف." };
  }
  if (refs.length >= PINNED_LIMIT) {
    return { refs: [...refs], error: `بلغت المثبتات الحد الأقصى (${PINNED_LIMIT}). ألغِ تثبيت صنف لإضافة غيره.` };
  }
  return { refs: ordered([...refs.map((ref) => ref.product_id), productId]), error: null };
}

export function unpinProduct(refs: readonly PinnedRef[], productId: string): PinnedRef[] {
  return ordered(refs.filter((ref) => ref.product_id !== productId).map((ref) => ref.product_id));
}

/** Moves a pinned product one place up (-1) or down (1). */
export function movePinned(refs: readonly PinnedRef[], productId: string, direction: -1 | 1): PinnedRef[] {
  const ids = refs.map((ref) => ref.product_id);
  const from = ids.indexOf(productId);
  const to = from + direction;
  if (from < 0 || to < 0 || to >= ids.length) {
    return [...refs];
  }
  [ids[from], ids[to]] = [ids[to], ids[from]];
  return ordered(ids);
}

/** Moves a pinned product to the place of another, as when it is dropped there. */
export function reorderPinned(refs: readonly PinnedRef[], productId: string, targetId: string): PinnedRef[] {
  const ids = refs.map((ref) => ref.product_id);
  const from = ids.indexOf(productId);
  const to = ids.indexOf(targetId);
  if (from < 0 || to < 0 || from === to) {
    return [...refs];
  }
  ids.splice(to, 0, ...ids.splice(from, 1));
  return ordered(ids);
}

export const samePinned = (a: readonly PinnedRef[], b: readonly PinnedRef[]) =>
  a.length === b.length && a.every((ref, index) => ref.product_id === b[index].product_id);
