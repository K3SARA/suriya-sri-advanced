import { PrismaClient } from '@prisma/client';

const baseClient = new PrismaClient({
  log: process.env.NODE_ENV === 'development' ? ['error', 'warn'] : ['error']
});

/**
 * Stock can never go below zero. Every route checks stock before taking it, but two bills
 * saved at the same moment can both pass that check. This guard looks at the row after the
 * update, inside the same transaction, so the second one is refused and rolled back.
 */
const STOCK_FIELDS = {
  product: ['currentStock', 'freeStock', 'damageStock'],
  lorryStock: ['quantity', 'freeQuantity']
} as const;

export class StockShortageError extends Error {}

function decrementedFields(data: any, fields: readonly string[]): string[] {
  if (!data || typeof data !== 'object') return [];
  return fields.filter(f => {
    const v = data[f];
    if (typeof v === 'number') return v < 0;
    return v && typeof v === 'object' && typeof v.decrement === 'number' && v.decrement > 0;
  });
}

function stockGuard(fields: readonly string[], what: string) {
  return async ({ args, query }: { args: any; query: (args: any) => Promise<any> }) => {
    const watched = decrementedFields(args?.data, fields);
    if (watched.length === 0) return query(args);
    if (args.select) {
      for (const f of watched) args.select[f] = true;
      if (what === 'warehouse') args.select.name = true;
    }
    const row = await query(args);
    const short = watched.find(f => typeof row?.[f] === 'number' && row[f] < 0);
    if (short) {
      const name = row?.name ? ` for "${row.name}"` : '';
      throw new StockShortageError(
        `Not enough ${what} stock${name}. It may have just been used by another bill. Please refresh and try again.`
      );
    }
    return row;
  };
}

export const prisma = baseClient.$extends({
  query: {
    product: { update: stockGuard(STOCK_FIELDS.product, 'warehouse') },
    lorryStock: { update: stockGuard(STOCK_FIELDS.lorryStock, 'lorry') }
  }
});

/** The plain client, for backup export and restore, which copy rows as they are. */
export const rawPrisma = baseClient;

export type { PrismaClient };
