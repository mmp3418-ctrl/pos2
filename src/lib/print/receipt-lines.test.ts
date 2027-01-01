import assert from "node:assert/strict";
import test from "node:test";

import { remainingBalance, paidOrTotal } from "@/lib/sales/balance";
import { rankProductMatches } from "@/lib/products/search";
import { isPrintBridgeUrl } from "@/lib/hardware/print-bridge";
import { saleReceiptLines } from "./receipt-lines";

test("remaining balance is total minus paid and never negative", () => {
  assert.equal(remainingBalance(20, 12.5), 7.5);
  assert.equal(remainingBalance(20, 20), 0);
  assert.equal(remainingBalance(20, 25), 0);
  assert.equal(remainingBalance(Number.NaN, 1), 0);
  assert.equal(paidOrTotal(undefined, 18), 18);
  assert.equal(paidOrTotal("7.5", 18), 7.5);
});

test("an exact barcode ranks ahead of a partial name match", () => {
  const products = [
    { id: "a", name: "شاي أخضر", barcode: "111", sku: null },
    { id: "b", name: "سكر", barcode: "222", sku: null },
  ];
  const ranked = rankProductMatches(products, "111");
  assert.equal(ranked[0]?.id, "a");
  assert.equal(ranked.length, 1);
});

test("print bridge URLs accept http and https only", () => {
  assert.equal(isPrintBridgeUrl("http://127.0.0.1:9100/print"), true);
  assert.equal(isPrintBridgeUrl("ftp://127.0.0.1/print"), false);
  assert.equal(isPrintBridgeUrl("not-a-url"), false);
});

test("sale receipt lines include the invoice number and total", () => {
  const lines = saleReceiptLines(
    {
      invoice_number: "محلي-abcd",
      created_at: "2026-12-31T00:00:00.000Z",
      cashier_name: "كاشير",
      customer_name: null,
      items: [{ product_id: "p1", name: "شاي", barcode: "111", unit_price_minor: 1000, qty: 2 }],
      subtotal_minor: 2000,
      discount_minor: 0,
      total_minor: 2000,
      paid_minor: 2000,
      tendered_minor: 2000,
      change_minor: 0,
      remaining_minor: 0,
      payment_method: "cash",
    },
    {
      store_name: "متجر",
      logo_url: null,
      currency_code: "LYD",
      locale: "ar-LY",
      timezone: "Africa/Tripoli",
      phone: null,
      address: null,
      receipt_header: null,
      receipt_footer: null,
    },
  );
  assert.ok(lines.some((line) => line.includes("محلي-abcd")));
  assert.ok(lines.some((line) => line.includes("الإجمالي")));
});
