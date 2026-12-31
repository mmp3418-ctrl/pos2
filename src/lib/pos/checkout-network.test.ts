import assert from "node:assert/strict";
import test from "node:test";

import { isNetworkCheckoutFailure, isQueueableCheckoutFailure } from "./checkout-network";

test("treats fetch and timeout messages as retryable network failures", () => {
  assert.equal(isNetworkCheckoutFailure("Failed to fetch"), true);
  assert.equal(isNetworkCheckoutFailure("NetworkError when attempting to fetch resource."), true);
  assert.equal(isNetworkCheckoutFailure("المخزون غير كافٍ للصنف: حليب"), false);
  assert.equal(isNetworkCheckoutFailure(""), false);
});

test("queues checkout when the database function is missing or ambiguous", () => {
  assert.equal(isQueueableCheckoutFailure("هذه العملية غير متاحة في قاعدة البيانات. يلزم تحديث قاعدة البيانات."), true);
  assert.equal(isQueueableCheckoutFailure("PGRST203"), true);
  assert.equal(isQueueableCheckoutFailure("المخزون غير كافٍ للصنف: حليب"), false);
});
