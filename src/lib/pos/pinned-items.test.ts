import assert from "node:assert/strict";
import test from "node:test";

import { PINNED_LIMIT, movePinned, normalizePinned, pinProduct, reorderPinned, samePinned, unpinProduct } from "./pinned-items";

const ids = (refs: Array<{ product_id: string }>) => refs.map((ref) => ref.product_id);

test("pinned items keep ids and order only, without duplicates or junk", () => {
  const refs = normalizePinned([
    { product_id: "b", sort_order: 1, sale_price: 5, stock_qty: 3 },
    { product_id: "a", sort_order: 0 },
    { product_id: "b", sort_order: 2 },
    { product_id: "<script>", sort_order: 3 },
    { product_id: 7 },
    null,
  ]);
  assert.deepEqual(refs, [
    { product_id: "a", sort_order: 0 },
    { product_id: "b", sort_order: 1 },
  ]);
  assert.deepEqual(normalizePinned("nope"), []);
});

test("pinning stops at the limit with a clear message", () => {
  let refs = normalizePinned([]);
  for (let index = 0; index < PINNED_LIMIT; index += 1) {
    refs = pinProduct(refs, `p${index}`).refs;
  }
  assert.equal(refs.length, PINNED_LIMIT);
  const full = pinProduct(refs, "extra");
  assert.equal(full.refs.length, PINNED_LIMIT);
  assert.match(full.error ?? "", /الحد الأقصى/);
  assert.equal(pinProduct(refs, "p0").error, null);
  assert.equal(normalizePinned(Array.from({ length: 30 }, (_, index) => ({ product_id: `x${index}` }))).length, PINNED_LIMIT);
});

test("unpinning and reordering renumber the list", () => {
  const refs = normalizePinned([{ product_id: "a" }, { product_id: "b" }, { product_id: "c" }]);
  assert.deepEqual(ids(unpinProduct(refs, "b")), ["a", "c"]);
  assert.deepEqual(unpinProduct(refs, "b").map((ref) => ref.sort_order), [0, 1]);
  assert.deepEqual(ids(movePinned(refs, "c", -1)), ["a", "c", "b"]);
  assert.deepEqual(ids(movePinned(refs, "a", -1)), ["a", "b", "c"]);
  assert.deepEqual(ids(movePinned(refs, "c", 1)), ["a", "b", "c"]);
  assert.deepEqual(ids(reorderPinned(refs, "a", "c")), ["b", "c", "a"]);
  assert.deepEqual(ids(reorderPinned(refs, "c", "a")), ["c", "a", "b"]);
  assert.equal(samePinned(refs, movePinned(refs, "missing", 1)), true);
});
