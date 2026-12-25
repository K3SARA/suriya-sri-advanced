/**
 * Bundle (case) counts for bottled drinks, used on the lorry loading lists.
 *
 * Bottles per bundle depend on the bottle size, which is read from the product name
 * (for example "Pepsi 250ml", "Cola 1L", "Sprite 1.5 Ltr"). Water is packed differently
 * from soft drinks; a product is water when its name contains "water" or "Aquafina".
 *   Soft drinks: 200ml = 24, 250ml = 30, 400ml = 24, 1000ml (1L) = 12, 1500ml (1.5L) = 12, 2000ml (2L) = 9
 *   Water:       500ml = 24, 1000ml (1L) = 15, 1500ml (1.5L) = 12
 * Products with another size, or no size in the name, get no bundle count.
 */
export const BOTTLES_PER_BUNDLE: Record<number, number> = {
  200: 24,
  250: 30,
  400: 24,
  1000: 12,
  1500: 12,
  2000: 9
};

export const WATER_BOTTLES_PER_BUNDLE: Record<number, number> = {
  500: 24,
  1000: 15,
  1500: 12
};

/** Water is packed in different bundle sizes from soft drinks. */
export function isWater(name: string | null | undefined): boolean {
  return !!name && /\b(water|aquafina)\b/i.test(name);
}

/** Bottle size in ml taken from a product name, or null if the name has no size. */
export function bottleSizeMl(name: string | null | undefined): number | null {
  if (!name) return null;
  const m = /(\d+(?:[.,]\d+)?)\s*(ml|l|ltr|ltrs|liter|liters|litre|litres)\b/i.exec(name);
  if (!m) return null;
  const value = parseFloat(m[1].replace(',', '.'));
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(m[2].toLowerCase() === 'ml' ? value : value * 1000);
}

/** Bottles in one bundle for this product, or null if it is not packed in bundles. */
export function bottlesPerBundle(name: string | null | undefined): number | null {
  const ml = bottleSizeMl(name);
  if (ml == null) return null;
  const table = isWater(name) ? WATER_BOTTLES_PER_BUNDLE : BOTTLES_PER_BUNDLE;
  return table[ml] ?? null;
}

export interface BundleSplit {
  perBundle: number;
  bundles: number;
  singles: number;
}

/** Split a quantity into full bundles and single bottles. Null if the product has no bundle size. */
export function splitIntoBundles(qty: number, name: string | null | undefined): BundleSplit | null {
  const perBundle = bottlesPerBundle(name);
  if (!perBundle || !Number.isFinite(qty) || qty < 0) return null;
  const whole = Math.floor(qty);
  return { perBundle, bundles: Math.floor(whole / perBundle), singles: whole % perBundle };
}

/** "1 bundle", "1 bundle 3 singles", "3 singles", or "—" when the product has no bundle size. */
export function bundleText(qty: number, name: string | null | undefined): string {
  const split = splitIntoBundles(qty, name);
  if (!split) return '—';
  const parts: string[] = [];
  if (split.bundles > 0) parts.push(`${split.bundles} bundle${split.bundles === 1 ? '' : 's'}`);
  if (split.singles > 0 || split.bundles === 0) parts.push(`${split.singles} single${split.singles === 1 ? '' : 's'}`);
  return parts.join(' ');
}

/** Totals for a list: all full bundles and all loose bottles (only products that come in bundles). */
export function bundleTotals(rows: { qty: number; name: string | null | undefined }[]): { bundles: number; singles: number } {
  return rows.reduce(
    (sum, r) => {
      const s = splitIntoBundles(r.qty, r.name);
      if (s) {
        sum.bundles += s.bundles;
        sum.singles += s.singles;
      }
      return sum;
    },
    { bundles: 0, singles: 0 }
  );
}
