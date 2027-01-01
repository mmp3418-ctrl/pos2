import { normalizeBarcodeInput } from "@/lib/utils";

export type SearchableProduct = {
  id: string;
  name: string;
  barcode?: string | null;
  sku?: string | null;
};

export function buildProductIndex<T extends SearchableProduct>(products: readonly T[]): Map<string, T> {
  const index = new Map<string, T>();
  for (const product of products) {
    if (product.barcode) {
      index.set(normalizeBarcodeInput(product.barcode), product);
    }
    if (product.sku) {
      index.set(normalizeBarcodeInput(product.sku), product);
    }
  }
  return index;
}

export function matchProductQuery<T extends SearchableProduct>(
  product: T,
  query: string,
  normalizedQuery = normalizeBarcodeInput(query),
): boolean {
  if (!query) {
    return true;
  }
  if (product.name.toLowerCase().includes(query.toLowerCase())) {
    return true;
  }
  if (product.barcode && normalizeBarcodeInput(product.barcode).includes(normalizedQuery)) {
    return true;
  }
  return Boolean(product.sku && normalizeBarcodeInput(product.sku).includes(normalizedQuery));
}

/** Exact barcode or SKU hits come first so a scan lands on one row. */
export function rankProductMatches<T extends SearchableProduct>(
  products: readonly T[],
  query: string,
): T[] {
  const trimmed = query.trim();
  if (!trimmed) {
    return [...products];
  }
  const normalized = normalizeBarcodeInput(trimmed);
  const exact: T[] = [];
  const rest: T[] = [];
  for (const product of products) {
    const barcode = product.barcode ? normalizeBarcodeInput(product.barcode) : "";
    const sku = product.sku ? normalizeBarcodeInput(product.sku) : "";
    if (barcode === normalized || sku === normalized) {
      exact.push(product);
    } else if (matchProductQuery(product, trimmed, normalized)) {
      rest.push(product);
    }
  }
  return [...exact, ...rest];
}
