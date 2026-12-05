// Full backup / restore driven by the Prisma schema itself, so every table and every column is
// included automatically (also ones added later). Restore runs in one transaction: either the whole
// backup goes in, or nothing changes.
import { Prisma, PrismaClient } from '@prisma/client';

type DmmfModel = (typeof Prisma.dmmf.datamodel.models)[number];

// Not part of a business backup: AppConfig holds the server's own signing secret (settings are
// exported separately), and the GPS trail is very large and only used for the live map.
const EXCLUDED_MODELS = new Set(['AppConfig', 'LorryLocationHistory']);

const models = (): DmmfModel[] => Prisma.dmmf.datamodel.models.filter(m => !EXCLUDED_MODELS.has(m.name));

const delegateName = (modelName: string) => modelName.charAt(0).toLowerCase() + modelName.slice(1);

// "Order" -> "orders", "Lorry" -> "lorries": friendly count names for the screen
export function countKey(modelName: string): string {
  const base = delegateName(modelName);
  if (/[^aeiou]y$/.test(base)) return base.slice(0, -1) + 'ies';
  if (/(s|x|ch|sh)$/.test(base)) return base + 'es';
  return base + 's';
}

/** Models ordered so that every table comes after the tables it points to. */
function dependencyOrder(list: DmmfModel[]): DmmfModel[] {
  const byName = new Map(list.map(m => [m.name, m]));
  const deps = new Map<string, Set<string>>();
  for (const m of list) {
    const d = new Set<string>();
    for (const f of m.fields) {
      if (f.kind === 'object' && f.relationFromFields && f.relationFromFields.length > 0 && f.type !== m.name && byName.has(f.type)) {
        d.add(f.type);
      }
    }
    deps.set(m.name, d);
  }
  const ordered: DmmfModel[] = [];
  const done = new Set<string>();
  while (ordered.length < list.length) {
    const ready = list.filter(m => !done.has(m.name) && [...deps.get(m.name)!].every(d => done.has(d)));
    // A cycle (should not happen with this schema): take the rest in schema order
    const batch = ready.length > 0 ? ready : list.filter(m => !done.has(m.name));
    for (const m of batch) {
      ordered.push(m);
      done.add(m.name);
    }
  }
  return ordered;
}

/** Every business table, as plain rows. */
export async function exportAllTables(prisma: PrismaClient) {
  const tables: Record<string, any[]> = {};
  const counts: Record<string, number> = {};
  for (const m of models()) {
    const rows = await (prisma as any)[delegateName(m.name)].findMany();
    tables[m.name] = rows;
    counts[countKey(m.name)] = rows.length;
  }
  return { tables, counts };
}

/** Keep only the model's own columns, with dates turned back into Date objects. */
function toData(model: DmmfModel, row: any) {
  const data: Record<string, any> = {};
  for (const f of model.fields) {
    if (f.kind !== 'scalar' && f.kind !== 'enum') continue;
    if (!(f.name in row)) continue; // missing in an older backup: the column default applies
    const v = row[f.name];
    if (f.type === 'DateTime' && v !== null && v !== undefined) {
      const d = new Date(v);
      data[f.name] = isNaN(d.getTime()) ? null : d;
    } else {
      data[f.name] = v;
    }
  }
  return data;
}

export class RestoreError extends Error {}

/** Restore a v2 backup (data.tables). Rows with an id that already exists are updated. */
export async function restoreAllTables(prisma: PrismaClient, tables: Record<string, any[]>) {
  const counts: Record<string, number> = {};
  const ordered = dependencyOrder(models());

  await prisma.$transaction(async (tx: any) => {
    for (const model of ordered) {
      const rows = Array.isArray(tables[model.name]) ? tables[model.name] : [];
      counts[countKey(model.name)] = rows.length;
      if (rows.length === 0) continue;

      const idField = model.fields.find(f => f.isId)?.name || 'id';
      const delegate = tx[delegateName(model.name)];
      const existing = new Set<string>(
        (await delegate.findMany({ select: { [idField]: true } })).map((r: any) => r[idField])
      );

      const toCreate: any[] = [];
      for (const row of rows) {
        const data = toData(model, row);
        const id = data[idField];
        if (id === undefined || id === null) continue;
        try {
          if (existing.has(id)) {
            const { [idField]: _omit, ...rest } = data;
            await delegate.update({ where: { [idField]: id }, data: rest });
          } else if (model.name === 'User' && data.username) {
            // The same login under a different id (e.g. the admin created on first start):
            // take over that row so links to the backed-up id keep working.
            const sameName = await delegate.findUnique({ where: { username: data.username } });
            if (sameName) {
              await delegate.update({ where: { username: data.username }, data });
            } else {
              toCreate.push(data);
            }
          } else {
            toCreate.push(data);
          }
        } catch (err: any) {
          throw new RestoreError(`${model.name} ${id}: ${err?.message || err}`);
        }
      }

      for (let i = 0; i < toCreate.length; i += 500) {
        try {
          await delegate.createMany({ data: toCreate.slice(i, i + 500) });
        } catch (err: any) {
          const hint = err?.code === 'P2002'
            ? ' A record with the same number/code but a different id already exists. Restore into an empty database (Settings > Wipe all data) instead.'
            : '';
          throw new RestoreError(`${model.name}: ${err?.message?.split('\n').filter(Boolean).pop() || err}.${hint}`);
        }
      }
    }
  }, { maxWait: 60_000, timeout: 15 * 60_000 });

  return counts;
}
