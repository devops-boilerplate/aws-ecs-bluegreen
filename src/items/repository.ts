import { desc, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { items, type ItemRow } from "../db/schema.js";

export interface Item {
  id: string;
  name: string;
  createdAt: string;
}

export interface ItemsRepository {
  list(limit: number): Promise<Item[]>;
  get(id: string): Promise<Item | null>;
  create(name: string): Promise<Item>;
  delete(id: string): Promise<boolean>;
}

function toItem(row: ItemRow): Item {
  return {
    id: row.id,
    name: row.name,
    createdAt: row.createdAt.toISOString(),
  };
}

export function createItemsRepository(
  db: NodePgDatabase<typeof import("../db/schema.js")>,
): ItemsRepository {
  return {
    async list(limit) {
      const rows = await db
        .select()
        .from(items)
        .orderBy(desc(items.createdAt), desc(items.id))
        .limit(limit);
      return rows.map(toItem);
    },

    async get(id) {
      const rows = await db.select().from(items).where(eq(items.id, id)).limit(1);
      return rows[0] ? toItem(rows[0]) : null;
    },

    async create(name) {
      const rows = await db.insert(items).values({ name }).returning();
      return toItem(rows[0]!);
    },

    async delete(id) {
      const rows = await db
        .delete(items)
        .where(eq(items.id, id))
        .returning({ id: items.id });
      return rows.length > 0;
    },
  };
}
