import { sql } from "drizzle-orm";
import {
  check,
  index,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

export const items = pgTable(
  "items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("items_created_at_idx").on(table.createdAt, table.id),
    check("items_name_check", sql`char_length(${table.name}) between 1 and 200`),
  ],
);

export type ItemRow = typeof items.$inferSelect;
